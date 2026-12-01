/**
 * Pacotes de práticas avulsas que o aluno compra (migration 0035).
 *
 * Usado pela compra (pacote-praticas), pelo webhook (que registra o pacote pago),
 * pelo tutor (que gasta o saldo depois do limite do mês) e pelo repasse.
 */
import type Stripe from 'npm:stripe@18'
import type { clienteAdmin } from './cliente-admin.ts'

type Db = ReturnType<typeof clienteAdmin>

/** Marca o Checkout de um pacote, para o webhook não confundir com créditos. */
export const TIPO_PACOTE = 'pacote_praticas'
/** O pacote vale isto a partir do pagamento. */
export const VALIDADE_DIAS = 90

export type Oferta = { praticas: number; precoCentavos: number }

/** A oferta ativa do professor, ou null se ele não vende pacotes. */
export async function ofertaDoProfessor(db: Db, professorId: string): Promise<Oferta | null> {
  const { data } = await db
    .from('ofertas_pacote_praticas')
    .select('praticas, preco_centavos, ativa')
    .eq('professor_id', professorId)
    .maybeSingle()
  return data?.ativa ? { praticas: data.praticas, precoCentavos: data.preco_centavos } : null
}

/** Práticas que sobram nos pacotes válidos do aluno, e quando vence o primeiro com saldo. */
export async function saldoDosPacotes(db: Db, alunoId: string, professorId: string): Promise<{ saldo: number; vence: string | null }> {
  const { data: pacotes } = await db
    .from('pacotes_praticas')
    .select('id, praticas, valido_ate')
    .eq('aluno_id', alunoId)
    .eq('professor_id', professorId)
    .gt('valido_ate', new Date().toISOString())
    .order('valido_ate')
  if (!pacotes?.length) return { saldo: 0, vence: null }
  const { data: usadas } = await db
    .from('tutor_sessoes')
    .select('pacote_id')
    .in('pacote_id', pacotes.map((p) => p.id))
  let saldo = 0
  let vence: string | null = null
  for (const p of pacotes) {
    const sobra = p.praticas - (usadas ?? []).filter((s) => s.pacote_id === p.id).length
    if (sobra <= 0) continue
    saldo += sobra
    vence ??= p.valido_ate
  }
  return { saldo, vence }
}

/**
 * O Checkout pago vira pacote e cobrança (com repasse no vencimento). Só com o
 * pagamento confirmado: no Pix, `completed` chega `unpaid` e o pacote entra no
 * `async_payment_succeeded`. Idempotente pelo id da sessão do Checkout.
 */
export async function registrarPacotePago(db: Db, stripe: Stripe, sessao: Stripe.Checkout.Session): Promise<void> {
  const meta = sessao.metadata ?? {}
  if (meta.tipo !== TIPO_PACOTE || sessao.payment_status !== 'paid') return
  const praticas = Number(meta.praticas)
  const valor = sessao.amount_total ?? 0
  if (!meta.aluno_id || !meta.professor_id || !praticas || !valor) {
    console.error(`pacote ${sessao.id} sem aluno, professor, práticas ou valor`)
    return
  }

  const comprado = new Date()
  const validoAte = new Date(comprado.getTime() + VALIDADE_DIAS * 86_400_000).toISOString()
  const { error } = await db.from('pacotes_praticas').upsert(
    {
      professor_id: meta.professor_id,
      aluno_id: meta.aluno_id,
      praticas,
      valor_centavos: valor,
      comprado_em: comprado.toISOString(),
      valido_ate: validoAte,
      stripe_checkout_session_id: sessao.id,
    },
    { onConflict: 'stripe_checkout_session_id', ignoreDuplicates: true },
  )
  if (error) throw new Error(`pacotes_praticas: ${error.message}`)
  // O que está gravado vale (o evento repetido não muda as datas).
  const { data: pacote } = await db
    .from('pacotes_praticas')
    .select('id, professor_id, aluno_id, comprado_em, valido_ate, valor_centavos')
    .eq('stripe_checkout_session_id', sessao.id)
    .single()
  if (!pacote) throw new Error(`pacote ${sessao.id} não gravou`)

  const { error: erroCobranca } = await db.from('cobrancas_aluno').upsert(
    {
      pacote_id: pacote.id,
      professor_id: pacote.professor_id,
      aluno_id: pacote.aluno_id,
      periodo_inicio: pacote.comprado_em,
      periodo_fim: pacote.valido_ate,
      valor_centavos: pacote.valor_centavos,
      stripe_charge_id: await cobrancaDoPagamento(stripe, sessao),
    },
    { onConflict: 'pacote_id', ignoreDuplicates: true },
  )
  if (erroCobranca) throw new Error(`cobrancas_aluno (pacote): ${erroCobranca.message}`)
}

/** A cobrança (charge) do pagamento: é a `source_transaction` da transferência do repasse. */
async function cobrancaDoPagamento(stripe: Stripe, sessao: Stripe.Checkout.Session): Promise<string | null> {
  const pi = sessao.payment_intent
  if (!pi) return null
  try {
    const intent = typeof pi === 'string' ? await stripe.paymentIntents.retrieve(pi) : pi
    const carga = intent.latest_charge
    return !carga ? null : typeof carga === 'string' ? carga : carga.id
  } catch (e) {
    console.error('pacote: cobrança do pagamento', sessao.id, e)
    return null
  }
}
