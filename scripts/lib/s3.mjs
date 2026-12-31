/**
 * Cliente S3 mínimo (SigV4) para o script de migração e para os testes locais.
 * Espelha supabase/functions/_shared/r2.ts — mudou um, muda o outro.
 */
import { createHash, createHmac } from 'node:crypto'

const SERVICO = 's3'

export function configDeEnv(env = process.env) {
  const accountId = env.R2_ACCOUNT_ID?.trim()
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim()
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim()
  const bucketPrivado = env.R2_BUCKET?.trim()
  const bucketPublico = env.R2_PUBLIC_BUCKET?.trim()
  const publicBaseUrl = env.R2_PUBLIC_BASE_URL?.trim().replace(/\/+$/, '')
  const endpointEnv = env.R2_ENDPOINT?.trim().replace(/\/+$/, '')
  if (!accessKeyId || !secretAccessKey || !bucketPrivado) {
    throw new Error('Faltam R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY e R2_BUCKET.')
  }
  const endpoint = endpointEnv || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')
  if (!endpoint) throw new Error('Falta R2_ACCOUNT_ID ou R2_ENDPOINT.')
  return {
    endpoint,
    accessKeyId,
    secretAccessKey,
    bucketPrivado,
    bucketPublico: bucketPublico || '',
    publicBaseUrl: publicBaseUrl ? `${publicBaseUrl}/` : '',
    region: env.R2_REGION?.trim() || 'auto',
  }
}

export function chavePrivada(bucketLogico, caminho) {
  return `${bucketLogico}/${caminho}`
}

export async function enviarObjeto(config, bucket, chave, corpo, contentType, cacheControl) {
  const headers = { 'content-type': contentType }
  if (cacheControl) headers['cache-control'] = cacheControl
  const resposta = await requisicao(config, 'PUT', bucket, chave, { headers, body: corpo })
  if (!resposta.ok) throw new Error(`PUT ${chave} falhou (${resposta.status}): ${(await resposta.text()).slice(0, 200)}`)
}

export async function cabecaObjeto(config, bucket, chave) {
  const resposta = await requisicao(config, 'HEAD', bucket, chave)
  if (resposta.status === 404) return null
  if (!resposta.ok) throw new Error(`HEAD ${chave} falhou (${resposta.status})`)
  return {
    tamanho: Number(resposta.headers.get('content-length') || 0),
    tipo: resposta.headers.get('content-type'),
  }
}

export async function baixarObjeto(config, bucket, chave) {
  const resposta = await requisicao(config, 'GET', bucket, chave)
  if (!resposta.ok) throw new Error(`GET ${chave} falhou (${resposta.status})`)
  return new Uint8Array(await resposta.arrayBuffer())
}

export async function urlGetAssinada(config, bucket, chave, validadeSegundos) {
  return assinarUrl(config, 'GET', bucket, chave, validadeSegundos)
}

export async function listarChaves(config, bucket, prefixo = '') {
  const chaves = []
  let token = ''
  for (;;) {
    const params = new URLSearchParams({ 'list-type': '2', 'max-keys': '1000' })
    if (prefixo) params.set('prefix', prefixo)
    if (token) params.set('continuation-token', token)
    const url = `${config.endpoint}/${encodeURIComponent(bucket)}?${params}`
    const resposta = await requisicaoUrl(config, 'GET', url)
    if (!resposta.ok) throw new Error(`Listar ${bucket} falhou (${resposta.status}): ${(await resposta.text()).slice(0, 200)}`)
    const xml = await resposta.text()
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) chaves.push(decodeXml(m[1]))
    const truncado = /<IsTruncated>true<\/IsTruncated>/.test(xml)
    const proximo = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1]
    if (!truncado || !proximo) return chaves
    token = decodeXml(proximo)
  }
}

function decodeXml(valor) {
  return valor.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
}

export async function garantirBucket(config, bucket) {
  const resposta = await requisicao(config, 'PUT', bucket, '', { body: new Uint8Array() })
  // 409: o bucket já existe.
  if (!resposta.ok && resposta.status !== 409) {
    const texto = await resposta.text()
    if (!/BucketAlreadyOwnedByYou|BucketAlreadyExists/.test(texto)) {
      throw new Error(`Não consegui criar o bucket ${bucket} (${resposta.status}): ${texto.slice(0, 200)}`)
    }
  }
}

async function requisicao(config, metodo, bucket, chave, opcoes = {}) {
  return requisicaoUrl(config, metodo, urlDoObjeto(config, bucket, chave), opcoes)
}

async function requisicaoUrl(config, metodo, url, opcoes = {}) {
  const agora = new Date()
  const amzDate = dataAmz(agora)
  const dateStamp = amzDate.slice(0, 8)
  const body = opcoes.body ?? new Uint8Array()
  const payloadHash = sha256Hex(body)
  const headers = {
    host: new URL(config.endpoint).host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...(opcoes.headers || {}),
  }
  const authorization = await autorizacao(config, metodo, url, headers, payloadHash, amzDate, dateStamp)
  return fetch(url, { method: metodo, headers: { ...headers, authorization }, body: metodo === 'GET' || metodo === 'HEAD' ? undefined : body })
}

async function assinarUrl(config, metodo, bucket, chave, validadeSegundos, headersExtras = {}) {
  const url = new URL(urlDoObjeto(config, bucket, chave))
  const agora = new Date()
  const amzDate = dataAmz(agora)
  const dateStamp = amzDate.slice(0, 8)
  const credencial = `${config.accessKeyId}/${dateStamp}/${config.region}/${SERVICO}/aws4_request`
  const headers = { host: url.host, ...headersExtras }
  const signedHeaders = Object.keys(headers).map((h) => h.toLowerCase()).sort().join(';')

  url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256')
  url.searchParams.set('X-Amz-Credential', credencial)
  url.searchParams.set('X-Amz-Date', amzDate)
  url.searchParams.set('X-Amz-Expires', String(validadeSegundos))
  url.searchParams.set('X-Amz-SignedHeaders', signedHeaders)

  const canonicalRequest = [
    metodo,
    canonicalUri(url.pathname),
    canonicalQueryString(url.searchParams),
    canonicalHeadersDe(headers),
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n')
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    `${dateStamp}/${config.region}/${SERVICO}/aws4_request`,
    sha256Hex(canonicalRequest),
  ].join('\n')
  url.searchParams.set('X-Amz-Signature', hmacHex(chaveDeAssinatura(config.secretAccessKey, dateStamp, config.region), stringToSign))
  return url.toString()
}

async function autorizacao(config, metodo, urlTexto, headers, payloadHash, amzDate, dateStamp) {
  const url = new URL(urlTexto)
  const signedHeaders = Object.keys(headers).map((h) => h.toLowerCase()).sort().join(';')
  const canonicalRequest = [
    metodo,
    canonicalUri(url.pathname),
    canonicalQueryString(url.searchParams),
    canonicalHeadersDe(headers),
    signedHeaders,
    payloadHash,
  ].join('\n')
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    `${dateStamp}/${config.region}/${SERVICO}/aws4_request`,
    sha256Hex(canonicalRequest),
  ].join('\n')
  const assinatura = hmacHex(chaveDeAssinatura(config.secretAccessKey, dateStamp, config.region), stringToSign)
  return `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${dateStamp}/${config.region}/${SERVICO}/aws4_request, SignedHeaders=${signedHeaders}, Signature=${assinatura}`
}

function urlDoObjeto(config, bucket, chave) {
  if (!chave) return `${config.endpoint}/${encodeRfc3986(bucket)}`
  const caminho = chave.split('/').map((parte) => encodeRfc3986(parte)).join('/')
  return `${config.endpoint}/${encodeRfc3986(bucket)}/${caminho}`
}

function canonicalUri(pathname) {
  return pathname.split('/').map((parte) => encodeRfc3986(decodeURIComponent(parte))).join('/')
}

function canonicalQueryString(params) {
  return [...params.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)])
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

function canonicalHeadersDe(headers) {
  const porNome = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]))
  return [...porNome.keys()].sort().map((h) => `${h}:${porNome.get(h)}\n`).join('')
}

function encodeRfc3986(valor) {
  return encodeURIComponent(valor).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function dataAmz(data) {
  return data.toISOString().replace(/[:-]|\.\d{3}/g, '')
}

function sha256Hex(dados) {
  return createHash('sha256').update(dados).digest('hex')
}

function hmac(chave, dados) {
  return createHmac('sha256', chave).update(dados).digest()
}

function hmacHex(chave, dados) {
  return createHmac('sha256', chave).update(dados).digest('hex')
}

function chaveDeAssinatura(secret, dateStamp, region) {
  const kDate = hmac(`AWS4${secret}`, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, SERVICO)
  return hmac(kService, 'aws4_request')
}
