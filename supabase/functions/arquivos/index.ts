// Deno Edge Function — o professor autenticado pede URL pré-assinada, apaga
// ou confere existência de arquivo no R2. O navegador nunca vê a chave secreta.
//
// A regra de acesso é a mesma das policies antigas do Storage (0004/0005/0006):
// o primeiro segmento do caminho tem de ser o id do professor. Bucket público
// `tutor-falas` não passa por aqui — a escrita é de tutor-gravar-falas.
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { CORS_HEADERS, respostaErro, respostaJson } from '../_shared/cors.ts'
import {
  apagarObjetos,
  caminhoDoProfessor,
  ehBucketPrivado,
  lerConfigR2,
  objetoExiste,
  urlGetAssinada,
  urlPutAssinada,
} from '../_shared/r2.ts'

const VALIDADE_MAX_S = 3600
const VALIDADE_UPLOAD_S = 900
const MAX_CAMINHOS = 100

type Pedido = {
  acao?: unknown
  bucket?: unknown
  caminho?: unknown
  caminhos?: unknown
  contentType?: unknown
  validade?: unknown
  exigirExistencia?: unknown
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS })
  if (req.method !== 'POST') return respostaErro('Método não permitido.', 405)

  const autorizacao = req.headers.get('Authorization')
  if (!autorizacao) return respostaErro('Não autenticado.', 401)

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: autorizacao } },
    auth: { persistSession: false },
  })
  const { data: sessao, error: erroSessao } = await db.auth.getUser()
  if (erroSessao || !sessao.user) return respostaErro('Sessão inválida ou expirada.', 401)

  const { data: professor } = await db.from('professores').select('id').eq('id', sessao.user.id).maybeSingle()
  if (!professor) return respostaErro('Só o professor acessa estes arquivos.', 403)

  let pedido: Pedido
  try {
    pedido = await req.json()
  } catch {
    return respostaErro('Corpo inválido.')
  }

  if (!ehBucketPrivado(pedido.bucket)) return respostaErro('Bucket inválido.')
  const bucket = pedido.bucket
  const professorId = sessao.user.id

  let config
  try {
    config = lerConfigR2({ get: (nome) => Deno.env.get(nome) })
  } catch (e) {
    return respostaErro(e instanceof Error ? e.message : 'R2 não configurado.', 500)
  }

  try {
    if (pedido.acao === 'assinar-upload') {
      if (!caminhoDoProfessor(pedido.caminho, professorId)) return respostaErro('Caminho inválido.', 403)
      if (typeof pedido.contentType !== 'string' || !pedido.contentType) return respostaErro('contentType ausente.')
      const url = await urlPutAssinada(config, bucket, pedido.caminho, pedido.contentType, VALIDADE_UPLOAD_S)
      return respostaJson({ url, headers: { 'Content-Type': pedido.contentType } })
    }

    if (pedido.acao === 'assinar-download') {
      if (!caminhoDoProfessor(pedido.caminho, professorId)) return respostaErro('Caminho inválido.', 403)
      const validade = validadeDe(pedido.validade)
      if (pedido.exigirExistencia === true) {
        const existe = await objetoExiste(config, bucket, pedido.caminho)
        if (!existe) return respostaJson({ url: null })
      }
      const url = await urlGetAssinada(config, bucket, pedido.caminho, validade)
      return respostaJson({ url })
    }

    if (pedido.acao === 'assinar-downloads') {
      const caminhos = listaDeCaminhos(pedido.caminhos, professorId)
      if (!caminhos) return respostaErro('Caminhos inválidos.', 403)
      const validade = validadeDe(pedido.validade)
      const exigir = pedido.exigirExistencia === true
      const urls = []
      for (const caminho of caminhos) {
        if (exigir && !(await objetoExiste(config, bucket, caminho))) {
          urls.push({ caminho, url: null })
          continue
        }
        urls.push({ caminho, url: await urlGetAssinada(config, bucket, caminho, validade) })
      }
      return respostaJson({ urls })
    }

    if (pedido.acao === 'apagar') {
      const caminhos = listaDeCaminhos(pedido.caminhos, professorId)
      if (!caminhos) return respostaErro('Caminhos inválidos.', 403)
      await apagarObjetos(config, bucket, caminhos)
      return respostaJson({ ok: true })
    }

    return respostaErro('Ação desconhecida.')
  } catch (e) {
    console.error('arquivos:', e)
    return respostaErro(e instanceof Error ? e.message : 'Falha no armazenamento.', 500)
  }
})

function validadeDe(valor: unknown): number {
  if (typeof valor !== 'number' || !Number.isFinite(valor)) return VALIDADE_MAX_S
  return Math.min(VALIDADE_MAX_S, Math.max(60, Math.floor(valor)))
}

function listaDeCaminhos(valor: unknown, professorId: string): string[] | null {
  if (!Array.isArray(valor) || valor.length === 0 || valor.length > MAX_CAMINHOS) return null
  const caminhos: string[] = []
  for (const item of valor) {
    if (!caminhoDoProfessor(item, professorId)) return null
    caminhos.push(item)
  }
  return caminhos
}

// Mantém o tipo no escopo do arquivo para o bundler não reclamar de import só de tipo
// em alguns alvos — o valor é usado acima via ehBucketPrivado.
export type { BucketPrivado }
