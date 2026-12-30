import { supabase } from '@/lib/supabase'
import { extrairMensagemDeErro } from '@/lib/erro-edge-function'

/**
 * Arquivos privados no Cloudflare R2.
 *
 * O navegador não fala com o R2 com credencial nenhuma: pede à Edge Function
 * `arquivos` uma URL pré-assinada e sobe ou baixa direto. A função confere o
 * JWT do professor e o prefixo do caminho — a mesma regra das policies antigas
 * do Storage.
 */

export type BucketPrivado = 'materiais' | 'audio-respostas' | 'audio-questoes'

type CorpoArquivo = Blob | ArrayBuffer | Uint8Array

async function chamarArquivos<T>(corpo: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('arquivos', { body: corpo })
  if (error) throw new Error(await extrairMensagemDeErro(error))
  if (data && typeof data === 'object' && 'erro' in data && typeof data.erro === 'string') {
    throw new Error(data.erro)
  }
  return data as T
}

export async function enviarArquivo(
  bucket: BucketPrivado,
  caminho: string,
  corpo: CorpoArquivo,
  contentType: string,
): Promise<void> {
  const { url, headers } = await chamarArquivos<{ url: string; headers: Record<string, string> }>({
    acao: 'assinar-upload',
    bucket,
    caminho,
    contentType,
  })
  const resposta = await fetch(url, {
    method: 'PUT',
    headers,
    body: corpo instanceof Uint8Array ? new Blob([corpo.slice()]) : corpo,
  })
  if (!resposta.ok) throw new Error('Não consegui enviar o arquivo.')
}

export async function urlAssinadaArquivo(
  bucket: BucketPrivado,
  caminho: string,
  validade = 3600,
  exigirExistencia = false,
): Promise<string | null> {
  const { url } = await chamarArquivos<{ url: string | null }>({
    acao: 'assinar-download',
    bucket,
    caminho,
    validade,
    exigirExistencia,
  })
  return url
}

export async function urlsAssinadasArquivo(
  bucket: BucketPrivado,
  caminhos: string[],
  validade = 3600,
  exigirExistencia = false,
): Promise<Map<string, string | null>> {
  if (caminhos.length === 0) return new Map()
  const { urls } = await chamarArquivos<{ urls: { caminho: string; url: string | null }[] }>({
    acao: 'assinar-downloads',
    bucket,
    caminhos,
    validade,
    exigirExistencia,
  })
  return new Map(urls.map((item) => [item.caminho, item.url]))
}

/** Melhor esforço, como o `storage.remove` antigo: falha aqui não derruba o apagar no banco. */
export async function removerArquivos(bucket: BucketPrivado, caminhos: string[]): Promise<void> {
  if (caminhos.length === 0) return
  try {
    await chamarArquivos({ acao: 'apagar', bucket, caminhos })
  } catch {
    /* arquivo órfão é lixo, não vazamento */
  }
}
