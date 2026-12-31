#!/usr/bin/env node
/**
 * Testes do armazenamento R2 sem credencial real.
 * Sobe um MinIO local (S3 compatível), exercita assinatura, upload, download
 * pré-assinado, e a migração (cópia + reexecução + reescrita de URL).
 *
 *   node scripts/testar-r2.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { caminhoDoProfessor, chavePrivada, ehBucketPrivado, lerConfigR2 } from '../supabase/functions/_shared/r2.ts'
import {
  baixarObjeto,
  cabecaObjeto,
  configDeEnv,
  enviarObjeto,
  garantirBucket,
  listarChaves,
  urlGetAssinada,
} from './lib/s3.mjs'
import { caminhoDeUrlSupabase } from './migrar-storage-para-r2.mjs'

const MINIO = process.env.MINIO_BIN || '/tmp/minio'
const PORTA_S3 = 19000
const PORTA_SUPABASE = 19001
const ACCESS = 'minioadmin'
const SECRET = 'minioadminsecret'

let falhas = 0
function assert(cond, msg) {
  if (!cond) {
    falhas++
    console.error(`FALHOU: ${msg}`)
  } else {
    console.log(`ok  ${msg}`)
  }
}

assert(ehBucketPrivado('materiais'), 'materiais é bucket privado')
assert(!ehBucketPrivado('tutor-falas'), 'tutor-falas não entra no bucket privado')
assert(caminhoDoProfessor('prof-1/arquivo.pdf', 'prof-1'), 'caminho do próprio professor passa')
assert(!caminhoDoProfessor('prof-2/arquivo.pdf', 'prof-1'), 'caminho de outro professor é recusado')
assert(!caminhoDoProfessor('prof-1/../prof-2/x', 'prof-1'), 'caminho com .. é recusado')
assert(chavePrivada('materiais', 'prof-1/a.pdf') === 'materiais/prof-1/a.pdf', 'chave privada prefixa o bucket lógico')
assert(
  caminhoDeUrlSupabase('https://xyz.supabase.co/storage/v1/object/sign/materiais/prof-1/a.pdf?token=abc') === 'prof-1/a.pdf',
  'URL assinada do Supabase vira caminho',
)
assert(caminhoDeUrlSupabase('prof-1/a.pdf') === null, 'caminho já relativo não é reescrito')

const pasta = mkdtempSync(join(tmpdir(), 'minio-r2-'))
const minio = spawn(MINIO, ['server', pasta, '--address', `127.0.0.1:${PORTA_S3}`, '--console-address', '127.0.0.1:19002'], {
  env: { ...process.env, MINIO_ROOT_USER: ACCESS, MINIO_ROOT_PASSWORD: SECRET },
  stdio: ['ignore', 'pipe', 'pipe'],
})

try {
  await esperar(`http://127.0.0.1:${PORTA_S3}/minio/health/live`)

  const env = {
    R2_ENDPOINT: `http://127.0.0.1:${PORTA_S3}`,
    R2_ACCESS_KEY_ID: ACCESS,
    R2_SECRET_ACCESS_KEY: SECRET,
    R2_BUCKET: 'vocab-privado',
    R2_PUBLIC_BUCKET: 'vocab-publico',
    R2_PUBLIC_BASE_URL: 'https://falas.example',
    R2_REGION: 'us-east-1',
  }
  const nodeCfg = configDeEnv(env)
  const denoCfg = lerConfigR2({ get: (nome) => env[nome] })
  assert(denoCfg.bucketPrivado === 'vocab-privado', 'config do Deno lê o bucket privado')

  await garantirBucket(nodeCfg, nodeCfg.bucketPrivado)
  await garantirBucket(nodeCfg, nodeCfg.bucketPublico)

  const pdf = new TextEncoder().encode('%PDF-teste')
  await enviarObjeto(nodeCfg, nodeCfg.bucketPrivado, 'materiais/prof-1/a.pdf', pdf, 'application/pdf')
  const cabeca = await cabecaObjeto(nodeCfg, nodeCfg.bucketPrivado, 'materiais/prof-1/a.pdf')
  assert(cabeca?.tamanho === pdf.byteLength, 'HEAD devolve o tamanho gravado')

  const baixado = await baixarObjeto(nodeCfg, nodeCfg.bucketPrivado, 'materiais/prof-1/a.pdf')
  assert(new TextDecoder().decode(baixado) === '%PDF-teste', 'GET devolve o mesmo conteúdo')

  const assinada = await urlGetAssinada(nodeCfg, nodeCfg.bucketPrivado, 'materiais/prof-1/a.pdf', 120)
  const viaUrl = await fetch(assinada)
  assert(viaUrl.ok, 'URL pré-assinada baixa o objeto privado')
  assert(await viaUrl.text() === '%PDF-teste', 'conteúdo da URL pré-assinada confere')

  const semAssinatura = await fetch(`${nodeCfg.endpoint}/${nodeCfg.bucketPrivado}/materiais/prof-1/a.pdf`)
  assert(semAssinatura.status === 403 || semAssinatura.status === 401, 'objeto privado sem assinatura é recusado')

  // Mesmo cliente Deno (Web Crypto) contra o MinIO.
  const { enviarObjeto: enviarDeno, objetoExiste, urlGetAssinada: assinarDeno } = await import('../supabase/functions/_shared/r2.ts')
  await enviarDeno(denoCfg, 'audio-questoes', 'prof-1/q.wav', new TextEncoder().encode('RIFF'), { contentType: 'audio/wav' })
  assert(await objetoExiste(denoCfg, 'audio-questoes', 'prof-1/q.wav'), 'cliente Deno grava e encontra o objeto')
  assert(!(await objetoExiste(denoCfg, 'materiais', 'prof-1/nao-existe.jpg')), 'HEAD de objeto ausente devolve falso')
  const urlDeno = await assinarDeno(denoCfg, 'audio-questoes', 'prof-1/q.wav', 60)
  const audio = await fetch(urlDeno)
  assert(audio.ok && (await audio.text()) === 'RIFF', 'URL pré-assinada do cliente Deno funciona')

  await enviarObjeto(nodeCfg, nodeCfg.bucketPublico, 'fala.mp3', new TextEncoder().encode('ID3'), 'audio/mpeg')
  const chaves = await listarChaves(nodeCfg, nodeCfg.bucketPublico)
  assert(chaves.includes('fala.mp3'), 'listagem do bucket público encontra a fala')

  await testarMigracao(nodeCfg)
} finally {
  minio.kill('SIGTERM')
  rmSync(pasta, { recursive: true, force: true })
}

if (falhas > 0) {
  console.error(`\n${falhas} falha(s)`)
  process.exit(1)
}
console.log('\nTodos os testes de R2 passaram.')

async function testarMigracao(nodeCfg) {
  const objetos = {
    'materiais/prof-1/livro.pdf': { corpo: 'pdf-antigo', tipo: 'application/pdf' },
    'materiais/prof-1/miniaturas/livro.jpg': { corpo: 'jpg', tipo: 'image/jpeg' },
    'audio-respostas/prof-1/atr/q.webm': { corpo: 'webm', tipo: 'audio/webm' },
    'tutor-falas/abc.mp3': { corpo: 'mp3', tipo: 'audio/mpeg' },
  }
  const banco = {
    materiais: [{ id: 'm1', storage_path: 'https://xyz.supabase.co/storage/v1/object/sign/materiais/prof-1/livro.pdf?token=t' }],
    questoes: [{ id: 'q1', audio_path: 'prof-1/q.wav' }],
    respostas: [],
    professores: [{ id: 'prof-1', foto_url: null }],
  }

  const servidor = createServer(async (req, res) => {
    const url = new URL(req.url, `http://127.0.0.1:${PORTA_SUPABASE}`)
    if (req.method === 'POST' && url.pathname.startsWith('/storage/v1/object/list/')) {
      const bucket = url.pathname.split('/').pop()
      const body = JSON.parse(await ler(req) || '{}')
      const prefixo = body.prefix || ''
      const vistos = new Map()
      for (const chave of Object.keys(objetos)) {
        if (!chave.startsWith(`${bucket}/`)) continue
        const resto = chave.slice(bucket.length + 1)
        if (!resto.startsWith(prefixo)) continue
        const depois = resto.slice(prefixo.length)
        const barra = depois.indexOf('/')
        if (barra === -1) vistos.set(depois, { name: depois, id: chave })
        else vistos.set(depois.slice(0, barra), { name: depois.slice(0, barra), id: null })
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([...vistos.values()]))
      return
    }
    if (req.method === 'GET' && url.pathname.startsWith('/storage/v1/object/')) {
      const chave = decodeURIComponent(url.pathname.slice('/storage/v1/object/'.length))
      const obj = objetos[chave]
      if (!obj) {
        res.writeHead(404)
        res.end('missing')
        return
      }
      res.writeHead(200, { 'Content-Type': obj.tipo })
      res.end(obj.corpo)
      return
    }
    if (req.method === 'GET' && url.pathname.startsWith('/rest/v1/')) {
      const tabela = url.pathname.slice('/rest/v1/'.length)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(banco[tabela] ?? []))
      return
    }
    if (req.method === 'PATCH' && url.pathname.startsWith('/rest/v1/')) {
      const tabela = url.pathname.slice('/rest/v1/'.length)
      const id = url.searchParams.get('id')?.replace('eq.', '')
      const patch = JSON.parse(await ler(req))
      const linha = (banco[tabela] ?? []).find((l) => l.id === id)
      if (linha) Object.assign(linha, patch)
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(404)
    res.end('no')
  })
  await new Promise((resolve) => servidor.listen(PORTA_SUPABASE, '127.0.0.1', resolve))

  const envMigracao = {
    ...process.env,
    SUPABASE_URL: `http://127.0.0.1:${PORTA_SUPABASE}`,
    SUPABASE_SERVICE_ROLE_KEY: 'service-role-de-teste',
    R2_ENDPOINT: nodeCfg.endpoint,
    R2_ACCESS_KEY_ID: nodeCfg.accessKeyId,
    R2_SECRET_ACCESS_KEY: nodeCfg.secretAccessKey,
    R2_BUCKET: nodeCfg.bucketPrivado,
    R2_PUBLIC_BUCKET: nodeCfg.bucketPublico,
    R2_REGION: nodeCfg.region,
  }

  const primeira = await rodarMigracao(envMigracao)
  assert(primeira.code === 0, `primeira migração termina bem\n${primeira.out}`)
  const pdf = await baixarObjeto(nodeCfg, nodeCfg.bucketPrivado, 'materiais/prof-1/livro.pdf')
  assert(new TextDecoder().decode(pdf) === 'pdf-antigo', 'migração copia o PDF com a chave prefixada')
  const fala = await baixarObjeto(nodeCfg, nodeCfg.bucketPublico, 'abc.mp3')
  assert(new TextDecoder().decode(fala) === 'mp3', 'migração copia a fala para o bucket público com a mesma chave')
  assert(banco.materiais[0].storage_path === 'prof-1/livro.pdf', 'URL do Storage no banco vira caminho')
  assert(banco.questoes[0].audio_path === 'prof-1/q.wav', 'caminho que já era relativo permanece')

  const segunda = await rodarMigracao(envMigracao)
  assert(segunda.code === 0, 'segunda migração também termina bem')
  assert(/pulados/.test(segunda.out) || /já no R2/.test(segunda.out), 'reexecução pula o que já está no R2')
  assert(objetos['materiais/prof-1/livro.pdf'].corpo === 'pdf-antigo', 'migração não apaga o objeto no Supabase simulado')

  servidor.close()
}

function rodarMigracao(env) {
  return new Promise((resolve) => {
    const filho = spawn(process.execPath, ['scripts/migrar-storage-para-r2.mjs'], {
      cwd: new URL('..', import.meta.url).pathname,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    filho.stdout.on('data', (d) => { out += d })
    filho.stderr.on('data', (d) => { out += d })
    filho.on('close', (code) => resolve({ code, out }))
  })
}

function ler(req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => resolve(body))
  })
}

async function esperar(url) {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(url)
      if (r.ok) return
    } catch {
      /* ainda subindo */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`MinIO não respondeu em ${url}`)
}
