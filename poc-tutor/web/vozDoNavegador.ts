/**
 * Transcrição pelo reconhecedor de fala do NAVEGADOR (`SpeechRecognition`):
 * custo zero, por isso é a primeira opção onde funciona.
 *
 * Só no computador. No celular o microfone costuma ser exclusivo: a gravação
 * e o reconhecedor disputam o mesmo mic e um deles recebe silêncio (medido em
 * uso real, decisão de 13/08/2026 em RespostaPronuncia.tsx). Lá continua o
 * Gemini Live.
 *
 * Se o reconhecedor não devolver texto (erro, rede, nada entendido),
 * `terminar()` devolve `null` e a página manda o áudio gravado para a função,
 * que transcreve com o Gemini. Depois de algumas falhas seguidas ele desliga
 * para o resto da aula: cada falha custa uma espera ao aluno.
 *
 * Limite conhecido: o motor do navegador puxa para o inglês plausível e pode
 * corrigir um erro de gramática ("They was" → "They were"). É a troca aceita
 * para cortar o custo da transcrição.
 */
import type { Transcritor, UsoDaTranscricao } from './vozAoVivo.ts'

/** `SpeechRecognition` não está na lib DOM do TypeScript: o tipo mínimo que usamos. */
type ResultadoFala = ArrayLike<{ transcript: string }> & { isFinal: boolean }
type Reconhecedor = {
  lang: string
  continuous: boolean
  interimResults: boolean
  maxAlternatives: number
  start: () => void
  stop: () => void
  abort: () => void
  onresult: ((e: { resultIndex: number; results: ArrayLike<ResultadoFala> }) => void) | null
  onerror: ((e: { error: string }) => void) | null
  onend: (() => void) | null
}
type ClasseReconhecedor = new () => Reconhecedor

/** Depois do fim da fala: quanto esperar o motor fechar o texto. */
const LIMITE_DEPOIS_DA_FALA_MS = 1200
/** Falhas seguidas até desistir do navegador nesta aula. */
const FALHAS_PARA_DESLIGAR = 3
/** Erros que não passam sozinhos: desliga na hora. */
const ERROS_PERMANENTES = new Set(['not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported'])

function classeDoNavegador(): ClasseReconhecedor | null {
  if (typeof window === 'undefined') return null
  const janela = window as unknown as { SpeechRecognition?: ClasseReconhecedor; webkitSpeechRecognition?: ClasseReconhecedor }
  return janela.SpeechRecognition ?? janela.webkitSpeechRecognition ?? null
}

/** `maxTouchPoints` em vez de user agent: a string de UA mente, o número de toques não. */
function ehCelular(): boolean {
  if (typeof navigator === 'undefined') return false
  return (navigator.maxTouchPoints ?? 0) > 1 && window.matchMedia('(pointer: coarse)').matches
}

export class TranscritorDoNavegador implements Transcritor {
  readonly nome = 'transcrito pelo navegador'
  private rec: Reconhecedor | null = null
  private ouvindo = false
  private finais = ''
  private parcial = ''
  private terminou: (() => void) | null = null
  private falhasSeguidas = 0
  private desligado = false
  private readonly Classe: ClasseReconhecedor

  private constructor(Classe: ClasseReconhecedor) {
    this.Classe = Classe
  }

  /** O transcritor do navegador, ou `null` onde ele não serve (celular, navegador sem a API). */
  static criar(): TranscritorDoNavegador | null {
    const Classe = classeDoNavegador()
    return Classe && !ehCelular() ? new TranscritorDoNavegador(Classe) : null
  }

  conectar(): Promise<void> {
    return Promise.resolve()
  }

  comecar(): void {
    this.descartarReconhecedor()
    this.finais = ''
    this.parcial = ''
    if (this.desligado) return
    const rec = new this.Classe()
    rec.lang = 'en-US'
    // Contínuo: quem decide o fim da fala é o nosso microfone (FIM_DA_FALA_MS), não o motor.
    rec.continuous = true
    // Parciais como rede: às vezes o motor nunca fecha o resultado final.
    rec.interimResults = true
    rec.maxAlternatives = 1
    rec.onresult = (e) => {
      let finais = ''
      let parcial = ''
      for (let i = 0; i < e.results.length; i++) {
        const r = e.results[i]
        if (r.isFinal) finais += `${r[0]?.transcript ?? ''} `
        else parcial += `${r[0]?.transcript ?? ''} `
      }
      this.finais = finais
      this.parcial = parcial
    }
    rec.onerror = (e) => {
      if (ERROS_PERMANENTES.has(e.error)) this.desligado = true
    }
    rec.onend = () => {
      // O motor parou sozinho no meio da fala (rede, tempo): tenta seguir ouvindo.
      if (this.ouvindo && this.rec === rec && !this.desligado) {
        try {
          rec.start()
          return
        } catch {
          // Já estava começando de novo: segue.
        }
      }
      this.terminou?.()
    }
    try {
      rec.start()
      this.rec = rec
      this.ouvindo = true
    } catch {
      this.ouvindo = false
    }
  }

  enviar(): void {
    // O navegador ouve o microfone por conta própria.
  }

  async terminar(): Promise<string | null> {
    const rec = this.rec
    if (!rec || !this.ouvindo) return this.contarFalha()
    this.ouvindo = false
    await new Promise<void>((ok) => {
      const limite = setTimeout(ok, LIMITE_DEPOIS_DA_FALA_MS)
      this.terminou = () => {
        clearTimeout(limite)
        ok()
      }
      try {
        rec.stop()
      } catch {
        ok()
      }
    })
    this.terminou = null
    this.descartarReconhecedor()
    const texto = `${this.finais}${this.parcial}`.replace(/\s+/g, ' ').trim()
    if (!texto) return this.contarFalha()
    this.falhasSeguidas = 0
    return texto
  }

  cancelar(): void {
    this.ouvindo = false
    this.descartarReconhecedor()
    this.finais = ''
    this.parcial = ''
  }

  fechar(): void {
    this.cancelar()
  }

  retirarUso(): UsoDaTranscricao | null {
    return null
  }

  private contarFalha(): null {
    this.falhasSeguidas += 1
    if (this.falhasSeguidas >= FALHAS_PARA_DESLIGAR) this.desligado = true
    return null
  }

  private descartarReconhecedor() {
    const rec = this.rec
    this.rec = null
    if (!rec) return
    rec.onresult = null
    rec.onerror = null
    rec.onend = null
    try {
      rec.abort()
    } catch {
      // Já tinha parado.
    }
  }
}
