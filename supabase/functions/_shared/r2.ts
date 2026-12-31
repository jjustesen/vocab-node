/**
 * Cliente S3 mínimo para o Cloudflare R2.
 *
 * As credenciais ficam só no servidor (secrets da Edge Function). O navegador
 * nunca as vê: recebe URL pré-assinada, sobe ou baixa direto no R2, e a
 * autorização (quem pode pedir qual caminho) fica em quem chama este módulo.
 *
 * Buckets lógicos do app e onde cada um cai no R2:
 *   materiais, audio-respostas, audio-questoes → bucket privado R2_BUCKET,
 *     chave `{bucket}/{caminho}` (os caminhos do banco não mudam)
 *   tutor-falas → bucket público R2_PUBLIC_BUCKET, chave `{caminho}`
 *     (a URL pública é R2_PUBLIC_BASE_URL + caminho)
 */

export const BUCKETS_PRIVADOS = ['materiais', 'audio-respostas', 'audio-questoes'] as const
export type BucketPrivado = (typeof BUCKETS_PRIVADOS)[number]
export type BucketLogico = BucketPrivado | 'tutor-falas'

export type ConfigR2 = {
  endpoint: string
  accessKeyId: string
  secretAccessKey: string
  bucketPrivado: string
  bucketPublico: string
  publicBaseUrl: string
  region: string
}

type Ambiente = { get(nome: string): string | undefined }

const REGIAO = 'auto'
const SERVICO = 's3'

export function lerConfigR2(env: Ambiente): ConfigR2 {
  const accountId = env.get('R2_ACCOUNT_ID')?.trim()
  const accessKeyId = env.get('R2_ACCESS_KEY_ID')?.trim()
  const secretAccessKey = env.get('R2_SECRET_ACCESS_KEY')?.trim()
  const bucketPrivado = env.get('R2_BUCKET')?.trim()
  const bucketPublico = env.get('R2_PUBLIC_BUCKET')?.trim()
  const publicBaseUrl = env.get('R2_PUBLIC_BASE_URL')?.trim().replace(/\/+$/, '')
  const endpointEnv = env.get('R2_ENDPOINT')?.trim().replace(/\/+$/, '')

  if (!accessKeyId || !secretAccessKey || !bucketPrivado || !bucketPublico || !publicBaseUrl) {
    throw new Error(
      'Faltam secrets do R2: R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_BUCKET e R2_PUBLIC_BASE_URL.',
    )
  }
  const endpoint = endpointEnv || (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : '')
  if (!endpoint) throw new Error('Falta R2_ACCOUNT_ID (ou R2_ENDPOINT) nos secrets do R2.')
  const region = env.get('R2_REGION')?.trim() || REGIAO

  return {
    endpoint,
    accessKeyId,
    secretAccessKey,
    bucketPrivado,
    bucketPublico,
    publicBaseUrl: `${publicBaseUrl}/`,
    region,
  }
}

export function ehBucketPrivado(valor: unknown): valor is BucketPrivado {
  return typeof valor === 'string' && (BUCKETS_PRIVADOS as readonly string[]).includes(valor)
}

/** Caminho seguro: sem `..`, sem barra inicial, primeiro segmento = professor. */
export function caminhoDoProfessor(caminho: unknown, professorId: string): caminho is string {
  if (typeof caminho !== 'string' || caminho.length === 0 || caminho.length > 512) return false
  if (caminho.startsWith('/') || caminho.includes('\\') || caminho.includes('\0')) return false
  const partes = caminho.split('/')
  if (partes.some((p) => p === '' || p === '.' || p === '..')) return false
  return partes[0] === professorId
}

export function chavePrivada(bucket: BucketPrivado, caminho: string): string {
  return `${bucket}/${caminho}`
}

export function urlPublicaDasFalas(config: ConfigR2): string {
  return config.publicBaseUrl
}

function bucketEChave(config: ConfigR2, bucket: BucketLogico, caminho: string): { bucket: string; chave: string } {
  if (bucket === 'tutor-falas') return { bucket: config.bucketPublico, chave: caminho }
  return { bucket: config.bucketPrivado, chave: chavePrivada(bucket, caminho) }
}

export async function enviarObjeto(
  config: ConfigR2,
  bucket: BucketLogico,
  caminho: string,
  corpo: Uint8Array,
  opcoes: { contentType: string; cacheControl?: string } ,
): Promise<void> {
  const destino = bucketEChave(config, bucket, caminho)
  const headers: Record<string, string> = { 'content-type': opcoes.contentType }
  if (opcoes.cacheControl) headers['cache-control'] = opcoes.cacheControl
  const resposta = await requisicaoAssinada(config, 'PUT', destino.bucket, destino.chave, {
    headers,
    body: corpo,
  })
  if (!resposta.ok) {
    throw new Error(`R2 recusou o upload (${resposta.status}): ${(await resposta.text()).slice(0, 200)}`)
  }
}

export async function objetoExiste(config: ConfigR2, bucket: BucketLogico, caminho: string): Promise<boolean> {
  const destino = bucketEChave(config, bucket, caminho)
  const resposta = await requisicaoAssinada(config, 'HEAD', destino.bucket, destino.chave)
  if (resposta.status === 404) return false
  if (!resposta.ok) {
    throw new Error(`R2 HEAD falhou (${resposta.status})`)
  }
  return true
}

export async function apagarObjetos(config: ConfigR2, bucket: BucketLogico, caminhos: string[]): Promise<void> {
  for (const caminho of caminhos) {
    const destino = bucketEChave(config, bucket, caminho)
    const resposta = await requisicaoAssinada(config, 'DELETE', destino.bucket, destino.chave)
    // 404: o arquivo já não existe — o mesmo que o Storage fazia, sem erro.
    if (!resposta.ok && resposta.status !== 404) {
      throw new Error(`R2 recusou apagar ${caminho} (${resposta.status})`)
    }
  }
}

export async function urlGetAssinada(
  config: ConfigR2,
  bucket: BucketPrivado,
  caminho: string,
  validadeSegundos: number,
): Promise<string> {
  const destino = bucketEChave(config, bucket, caminho)
  return assinarUrl(config, 'GET', destino.bucket, destino.chave, validadeSegundos)
}

export async function urlPutAssinada(
  config: ConfigR2,
  bucket: BucketPrivado,
  caminho: string,
  contentType: string,
  validadeSegundos: number,
): Promise<string> {
  const destino = bucketEChave(config, bucket, caminho)
  return assinarUrl(config, 'PUT', destino.bucket, destino.chave, validadeSegundos, {
    'content-type': contentType,
  })
}

// ── Assinatura AWS SigV4 ────────────────────────────────────────────────────

async function requisicaoAssinada(
  config: ConfigR2,
  metodo: string,
  bucket: string,
  chave: string,
  opcoes: { headers?: Record<string, string>; body?: Uint8Array } = {},
): Promise<Response> {
  const url = urlDoObjeto(config, bucket, chave)
  const agora = new Date()
  const amzDate = dataAmz(agora)
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = await sha256Hex(opcoes.body ?? new Uint8Array())
  const headers: Record<string, string> = {
    host: new URL(config.endpoint).host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...opcoes.headers,
  }
  const authorization = await autorizacao(config, metodo, url, headers, payloadHash, amzDate, dateStamp)
  return fetch(url, {
    method: metodo,
    headers: { ...headers, authorization },
    body: opcoes.body,
  })
}

async function assinarUrl(
  config: ConfigR2,
  metodo: string,
  bucket: string,
  chave: string,
  validadeSegundos: number,
  headersExtras: Record<string, string> = {},
): Promise<string> {
  const url = new URL(urlDoObjeto(config, bucket, chave))
  const agora = new Date()
  const amzDate = dataAmz(agora)
  const dateStamp = amzDate.slice(0, 8)
  const credencial = `${config.accessKeyId}/${dateStamp}/${config.region}/${SERVICO}/aws4_request`
  const headers: Record<string, string> = {
    host: url.host,
    ...headersExtras,
  }
  const signedHeaders = Object.keys(headers)
    .map((h) => h.toLowerCase())
    .sort()
    .join(';')

  url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256')
  url.searchParams.set('X-Amz-Credential', credencial)
  url.searchParams.set('X-Amz-Date', amzDate)
  url.searchParams.set('X-Amz-Expires', String(validadeSegundos))
  url.searchParams.set('X-Amz-SignedHeaders', signedHeaders)

  const canonicalQuery = canonicalQueryString(url.searchParams)
  const canonicalHeaders = canonicalHeadersDe(headers)
  const canonicalRequest = [
    metodo,
    canonicalUri(url.pathname),
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n')

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    `${dateStamp}/${config.region}/${SERVICO}/aws4_request`,
    await sha256Hex(canonicalRequest),
  ].join('\n')

  const assinatura = await hmacHex(await chaveDeAssinatura(config.secretAccessKey, dateStamp, config.region), stringToSign)
  url.searchParams.set('X-Amz-Signature', assinatura)
  return url.toString()
}

async function autorizacao(
  config: ConfigR2,
  metodo: string,
  urlTexto: string,
  headers: Record<string, string>,
  payloadHash: string,
  amzDate: string,
  dateStamp: string,
): Promise<string> {
  const url = new URL(urlTexto)
  const signedHeaders = Object.keys(headers)
    .map((h) => h.toLowerCase())
    .sort()
    .join(';')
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
    await sha256Hex(canonicalRequest),
  ].join('\n')
  const assinatura = await hmacHex(await chaveDeAssinatura(config.secretAccessKey, dateStamp, config.region), stringToSign)
  return `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${dateStamp}/${config.region}/${SERVICO}/aws4_request, SignedHeaders=${signedHeaders}, Signature=${assinatura}`
}

function urlDoObjeto(config: ConfigR2, bucket: string, chave: string): string {
  const caminho = chave
    .split('/')
    .map((parte) => encodeRfc3986(parte))
    .join('/')
  return `${config.endpoint}/${encodeRfc3986(bucket)}/${caminho}`
}

function canonicalUri(pathname: string): string {
  return pathname
    .split('/')
    .map((parte) => encodeRfc3986(decodeURIComponent(parte)))
    .join('/')
}

function canonicalQueryString(params: URLSearchParams): string {
  return [...params.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}

function canonicalHeadersDe(headers: Record<string, string>): string {
  const porNome = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()]))
  return [...porNome.keys()]
    .sort()
    .map((h) => `${h}:${porNome.get(h)}\n`)
    .join('')
}

function encodeRfc3986(valor: string): string {
  return encodeURIComponent(valor).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

function dataAmz(data: Date): string {
  return data.toISOString().replace(/[:-]|\.\d{3}/g, '')
}

async function sha256Hex(dados: string | Uint8Array): Promise<string> {
  const bytes = typeof dados === 'string' ? new TextEncoder().encode(dados) : dados
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return hex(hash)
}

async function hmac(chave: ArrayBuffer | Uint8Array, dados: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey('raw', chave, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(dados))
}

async function hmacHex(chave: ArrayBuffer, dados: string): Promise<string> {
  return hex(await hmac(chave, dados))
}

async function chaveDeAssinatura(secret: string, dateStamp: string, region: string): Promise<ArrayBuffer> {
  const kDate = await hmac(new TextEncoder().encode(`AWS4${secret}`), dateStamp)
  const kRegion = await hmac(kDate, region)
  const kService = await hmac(kRegion, SERVICO)
  return hmac(kService, 'aws4_request')
}

function hex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
