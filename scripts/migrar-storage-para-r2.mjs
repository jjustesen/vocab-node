#!/usr/bin/env node
/**
 * Copia todos os objetos dos buckets do Supabase Storage para o Cloudflare R2.
 *
 * Seguro para rodar de novo: se o objeto já existe no R2 com o mesmo tamanho,
 * pula. Não apaga nada no Supabase.
 *
 * Os caminhos gravados no banco (`storage_path`, `audio_path`) continuam iguais.
 * Se alguma coluna tiver URL completa do Storage do Supabase, o script troca
 * pelo caminho do objeto.
 *
 * Variáveis (nunca no front):
 *   SUPABASE_URL ou VITE_SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 *   R2_ACCOUNT_ID (ou R2_ENDPOINT)
 *   R2_ACCESS_KEY_ID
 *   R2_SECRET_ACCESS_KEY
 *   R2_BUCKET              bucket privado
 *   R2_PUBLIC_BUCKET       bucket público das falas do tutor
 *
 *   node scripts/migrar-storage-para-r2.mjs
 *   node scripts/migrar-storage-para-r2.mjs --dry-run
 */
import { pathToFileURL } from 'node:url'
import { cabecaObjeto, chavePrivada, configDeEnv, enviarObjeto } from './lib/s3.mjs'

const BUCKETS_PRIVADOS = ['materiais', 'audio-respostas', 'audio-questoes']
const BUCKET_PUBLICO = 'tutor-falas'
const dryRun = process.argv.includes('--dry-run')

const executandoDireto = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (executandoDireto) await main()

async function main() {
  const supabaseUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '')
  const serviceRole = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
  if (!supabaseUrl || !serviceRole) {
    throw new Error('Faltam SUPABASE_URL (ou VITE_SUPABASE_URL) e SUPABASE_SERVICE_ROLE_KEY.')
  }

  const r2 = configDeEnv()
  if (!r2.bucketPublico) throw new Error('Falta R2_PUBLIC_BUCKET.')

  const cabecalhosSupabase = {
    apikey: serviceRole,
    Authorization: `Bearer ${serviceRole}`,
  }

  const resumo = { copiados: 0, pulados: 0, falhas: 0, urlsAtualizadas: 0 }

  for (const bucket of BUCKETS_PRIVADOS) {
    const caminhos = await listarBucketSupabase(bucket, supabaseUrl, cabecalhosSupabase)
    console.log(`${bucket}: ${caminhos.length} objeto(s)`)
    for (const caminho of caminhos) {
      await copiar(bucket, caminho, r2.bucketPrivado, chavePrivada(bucket, caminho), supabaseUrl, cabecalhosSupabase, r2, resumo)
    }
  }

  {
    const caminhos = await listarBucketSupabase(BUCKET_PUBLICO, supabaseUrl, cabecalhosSupabase)
    console.log(`${BUCKET_PUBLICO}: ${caminhos.length} objeto(s)`)
    for (const caminho of caminhos) {
      await copiar(BUCKET_PUBLICO, caminho, r2.bucketPublico, caminho, supabaseUrl, cabecalhosSupabase, r2, resumo)
    }
  }

  await atualizarUrlsNoBanco(supabaseUrl, cabecalhosSupabase, resumo)

  console.log(
    dryRun
      ? `Simulação: ${resumo.copiados} seriam copiados, ${resumo.pulados} já estavam no R2, ${resumo.falhas} falha(s), ${resumo.urlsAtualizadas} URL(s) no banco.`
      : `Pronto: ${resumo.copiados} copiado(s), ${resumo.pulados} já no R2, ${resumo.falhas} falha(s), ${resumo.urlsAtualizadas} URL(s) atualizada(s) no banco. Nada foi apagado no Supabase.`,
  )
  if (resumo.falhas > 0) process.exit(1)
}

async function copiar(bucketSupabase, caminho, bucketR2, chaveR2, supabaseUrl, cabecalhosSupabase, r2, resumo) {
  try {
    const arquivo = await baixarDoSupabase(bucketSupabase, caminho, supabaseUrl, cabecalhosSupabase)
    const existente = await cabecaObjeto(r2, bucketR2, chaveR2)
    if (existente && existente.tamanho === arquivo.bytes.byteLength) {
      resumo.pulados++
      return
    }
    if (dryRun) {
      resumo.copiados++
      console.log(`  [dry-run] ${bucketSupabase}/${caminho} → ${bucketR2}/${chaveR2} (${arquivo.bytes.byteLength} B)`)
      return
    }
    await enviarObjeto(r2, bucketR2, chaveR2, arquivo.bytes, arquivo.tipo || 'application/octet-stream', arquivo.cacheControl)
    const conferido = await cabecaObjeto(r2, bucketR2, chaveR2)
    if (!conferido || conferido.tamanho !== arquivo.bytes.byteLength) {
      throw new Error('tamanho no R2 diferente do original')
    }
    resumo.copiados++
    console.log(`  copiado ${bucketSupabase}/${caminho}`)
  } catch (e) {
    resumo.falhas++
    console.error(`  FALHA ${bucketSupabase}/${caminho}: ${e instanceof Error ? e.message : e}`)
  }
}

async function listarBucketSupabase(bucket, supabaseUrl, cabecalhosSupabase) {
  const caminhos = []
  await listarPrefixo(bucket, '', caminhos, supabaseUrl, cabecalhosSupabase)
  return caminhos
}

async function listarPrefixo(bucket, prefixo, caminhos, supabaseUrl, cabecalhosSupabase) {
  for (let offset = 0; ; offset += 1000) {
    const resposta = await fetch(`${supabaseUrl}/storage/v1/object/list/${bucket}`, {
      method: 'POST',
      headers: { ...cabecalhosSupabase, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefix: prefixo, limit: 1000, offset }),
    })
    if (!resposta.ok) throw new Error(`Listar ${bucket}/${prefixo} falhou (${resposta.status}): ${await resposta.text()}`)
    const lista = await resposta.json()
    for (const item of lista) {
      const caminho = prefixo ? `${prefixo}${item.name}` : item.name
      // Pasta: o Storage devolve id nulo. Arquivo tem id.
      if (item.id == null) await listarPrefixo(bucket, `${caminho}/`, caminhos, supabaseUrl, cabecalhosSupabase)
      else caminhos.push(caminho)
    }
    if (lista.length < 1000) return
  }
}

async function baixarDoSupabase(bucket, caminho, supabaseUrl, cabecalhosSupabase) {
  const url = `${supabaseUrl}/storage/v1/object/${bucket}/${caminho.split('/').map(encodeURIComponent).join('/')}`
  const resposta = await fetch(url, { headers: cabecalhosSupabase })
  if (!resposta.ok) throw new Error(`download ${resposta.status}`)
  return {
    bytes: new Uint8Array(await resposta.arrayBuffer()),
    tipo: resposta.headers.get('content-type'),
    cacheControl: resposta.headers.get('cache-control') || undefined,
  }
}

/**
 * O app grava caminho, não URL. Mesmo assim, se alguma linha tiver URL do
 * Storage do Supabase, troca pelo caminho — o código novo assina o caminho.
 */
async function atualizarUrlsNoBanco(supabaseUrl, cabecalhosSupabase, resumo) {
  const alvos = [
    { tabela: 'materiais', coluna: 'storage_path' },
    { tabela: 'questoes', coluna: 'audio_path' },
    { tabela: 'respostas', coluna: 'audio_path' },
    { tabela: 'professores', coluna: 'foto_url' },
  ]
  for (const { tabela, coluna } of alvos) {
    const linhas = await lerColuna(tabela, coluna, supabaseUrl, cabecalhosSupabase)
    for (const linha of linhas) {
      const atual = linha[coluna]
      const novo = caminhoDeUrlSupabase(atual)
      if (!novo || novo === atual) continue
      resumo.urlsAtualizadas++
      console.log(`  ${tabela}.${coluna} ${linha.id}: URL → ${novo}`)
      if (dryRun) continue
      const resposta = await fetch(`${supabaseUrl}/rest/v1/${tabela}?id=eq.${linha.id}`, {
        method: 'PATCH',
        headers: {
          ...cabecalhosSupabase,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        },
        body: JSON.stringify({ [coluna]: novo }),
      })
      if (!resposta.ok) {
        resumo.falhas++
        console.error(`  FALHA ao atualizar ${tabela} ${linha.id}: ${resposta.status} ${await resposta.text()}`)
      }
    }
  }
}

async function lerColuna(tabela, coluna, supabaseUrl, cabecalhosSupabase) {
  const linhas = []
  for (let offset = 0; ; offset += 1000) {
    const resposta = await fetch(
      `${supabaseUrl}/rest/v1/${tabela}?select=id,${coluna}&${coluna}=not.is.null&limit=1000&offset=${offset}`,
      { headers: cabecalhosSupabase },
    )
    if (!resposta.ok) throw new Error(`Ler ${tabela}.${coluna} falhou (${resposta.status}): ${await resposta.text()}`)
    const lote = await resposta.json()
    linhas.push(...lote)
    if (lote.length < 1000) return linhas
  }
}

export function caminhoDeUrlSupabase(valor) {
  if (typeof valor !== 'string') return null
  const m = valor.match(/\/storage\/v1\/object\/(?:public|sign|authenticated)\/[^/]+\/([^?]+)/)
  if (!m) return null
  return decodeURIComponent(m[1])
}
