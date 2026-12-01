// Deno Edge Function — chamada pelo STRIPE, não por navegador nenhum.
//
// DEPLOY: `supabase functions deploy stripe-webhook --no-verify-jwt`.
// O Stripe não manda JWT do Supabase; a autenticação aqui é a assinatura
// do evento (STRIPE_WEBHOOK_SECRET), verificada antes de qualquer escrita.
//
// Este é o ÚNICO lugar que escreve `professores.plano` e `assinaturas` a
// partir de dinheiro de verdade. O fluxo inteiro:
//
//   checkout.session.completed        → primeira assinatura paga
//   customer.subscription.updated     → upgrade/downgrade/cancelamento agendado,
//                                       renovação, falha de cobrança (past_due)
//   customer.subscription.deleted     → assinatura morreu → volta ao gratuito
//
// E a compra de créditos do tutor (creditos-comprar, pagamento único):
//
//   checkout.session.completed (mode=payment, pago)   → soma os créditos
//   checkout.session.async_payment_succeeded          → idem, quando é Pix
//
// E a assinatura do ALUNO num plano do professor (plano-venda, 0033), que
// tem `metadata.tipo = 'plano_aluno'` e nunca mexe em `professores.plano`:
//
//   checkout.session.completed / invoice.paid  → cria conta, aluno, assinatura
//                                                e matrícula (uma vez só); cada
//                                                fatura paga vira uma cobrança
//                                                com repasse um mês depois
//   invoice.payment_failed                     → cancela NA HORA no Stripe e
//                                                encerra o acesso (sem carência)
//   customer.subscription.updated / deleted    → cancelamento agendado, fim
//
// E o pacote de práticas avulsas que o ALUNO compra (pacote-praticas, 0035),
// pagamento único com `metadata.tipo = 'pacote_praticas'`:
//
//   checkout.session.completed (pago) / async_payment_succeeded → pacote e
//                                                cobrança, com repasse no fim
//
// Idempotente por construção: cada evento sincroniza o estado ATUAL da
// subscription (upsert), então evento repetido ou fora de ordem converge.
import Stripe from 'npm:stripe@18'
import { clienteAdmin } from '../_shared/cliente-admin.ts'
import { clienteStripe, cryptoProvider, planoDoPrice } from '../_shared/stripe.ts'
import { encerrarAssinatura, garantirAssinatura, TIPO_PLANO_ALUNO } from '../_shared/assinatura-aluno.ts'
import { registrarPacotePago } from '../_shared/pacote-praticas.ts'

// past_due entra como "ainda pago": o Stripe está no meio das retentativas de
// cobrança e cortar o professor no primeiro cartão recusado seria brutal. Se
// todas falharem a subscription vira canceled/unpaid e aí sim cai a régua.
const STATUS_COM_ACESSO = ['active', 'trialing', 'past_due']

async function sincronizarAssinatura(sub: Stripe.Subscription): Promise<void> {
  if (sub.metadata?.tipo === TIPO_PLANO_ALUNO) return sincronizarAssinaturaDeAluno(sub)
  const admin = clienteAdmin()
  const customerId = typeof sub.customer === 'string' ? sub.customer : sub.customer.id

  // O elo Stripe → professor: metadata gravado no checkout; se faltar (ex.:
  // subscription criada à mão no dashboard), cai para a linha do customer.
  let professorId = sub.metadata?.professor_id
  if (!professorId) {
    const { data } = await admin
      .from('assinaturas')
      .select('professor_id')
      .eq('stripe_customer_id', customerId)
      .maybeSingle()
    professorId = data?.professor_id
  }
  if (!professorId) {
    console.error(`stripe-webhook: subscription ${sub.id} sem professor identificável (customer ${customerId})`)
    return
  }

  const item = sub.items.data[0]
  const planoPago = planoDoPrice(item?.price?.id)
  const temAcesso = STATUS_COM_ACESSO.includes(sub.status) && planoPago !== null
  const planoEfetivo = temAcesso ? planoPago! : 'gratuito'

  // `current_period_end` mudou de lugar entre versões da API do Stripe
  // (raiz → item); lemos os dois para não depender da versão pinada.
  const fimPeriodo =
    (item as unknown as { current_period_end?: number })?.current_period_end ??
    (sub as unknown as { current_period_end?: number }).current_period_end
  const { error: erroAssinatura } = await admin.from('assinaturas').upsert({
    professor_id: professorId,
    stripe_customer_id: customerId,
    stripe_subscription_id: sub.id,
    plano: planoEfetivo,
    status: sub.status,
    periodo_fim: fimPeriodo ? new Date(fimPeriodo * 1000).toISOString() : null,
    cancela_no_fim: sub.cancel_at_period_end,
    atualizado_em: new Date().toISOString(),
  })
  if (erroAssinatura) throw new Error(`assinaturas: ${erroAssinatura.message}`)

  const { error: erroProfessor } = await admin
    .from('professores')
    .update({ plano: planoEfetivo })
    .eq('id', professorId)
  if (erroProfessor) throw new Error(`professores: ${erroProfessor.message}`)
}

/**
 * Compra de créditos (creditos-comprar). Só soma com o pagamento confirmado:
 * no Pix, `checkout.session.completed` chega com `unpaid` e o crédito entra no
 * `async_payment_succeeded`. O id da sessão é a chave: o mesmo evento duas
 * vezes, ou os dois eventos, nunca somam duas vezes (creditos_adicionar).
 */
async function creditarCompra(sessao: Stripe.Checkout.Session): Promise<void> {
  if (sessao.metadata?.tipo !== 'creditos' || sessao.payment_status !== 'paid') return
  const professorId = sessao.metadata.professor_id
  // O valor pago de fato, não o do metadata: um cupom no checkout mudaria o total.
  const centavos = sessao.amount_total ?? Number(sessao.metadata.valor_centavos)
  if (!professorId || !centavos) {
    console.error(`stripe-webhook: compra de créditos ${sessao.id} sem professor ou valor`)
    return
  }
  const valor = centavos / 100
  const { error } = await clienteAdmin().rpc('creditos_adicionar', {
    p_professor: professorId,
    p_valor: valor,
    p_tipo: 'compra',
    p_origem: 'stripe',
    p_ref: sessao.id,
    p_descricao: `Compra de créditos (${valor.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })})`,
  })
  if (error) throw new Error(`creditos: ${error.message}`)
}

// ── Assinatura do aluno (0033) ─────────────────────────────────────────────

const STATUS_ENCERRADOS = ['canceled', 'unpaid', 'incomplete_expired']

async function sincronizarAssinaturaDeAluno(sub: Stripe.Subscription): Promise<void> {
  const db = clienteAdmin()
  if (STATUS_ENCERRADOS.includes(sub.status)) {
    const { data } = await db.from('assinaturas_aluno').select('id').eq('stripe_subscription_id', sub.id).maybeSingle()
    if (data) await encerrarAssinatura(db, data.id, 'cancelada')
    return
  }
  // 'incomplete': o primeiro pagamento ainda não passou. Só provisiona pago.
  if (sub.status === 'active' || sub.status === 'trialing') await garantirAssinatura(db, sub)
}

/** O id da assinatura de uma fatura: mudou de lugar na API de 2025 (parent.subscription_details). */
function assinaturaDaFatura(invoice: Stripe.Invoice): string | null {
  const antiga = (invoice as unknown as { subscription?: string | { id: string } | null }).subscription
  const nova = (invoice as unknown as { parent?: { subscription_details?: { subscription?: string | { id: string } } } }).parent
    ?.subscription_details?.subscription
  const v = nova ?? antiga
  return !v ? null : typeof v === 'string' ? v : v.id
}

/** A cobrança (charge) de uma fatura paga: é a `source_transaction` da transferência do repasse. */
async function cobrancaDaFatura(stripe: Stripe, invoice: Stripe.Invoice): Promise<string | null> {
  const antiga = (invoice as unknown as { charge?: string | { id: string } | null }).charge
  if (antiga) return typeof antiga === 'string' ? antiga : antiga.id
  try {
    const pagamentos = await stripe.invoicePayments.list({ invoice: invoice.id!, limit: 1 })
    const pi = pagamentos.data[0]?.payment?.payment_intent
    if (!pi) return null
    const intent = await stripe.paymentIntents.retrieve(typeof pi === 'string' ? pi : pi.id)
    const carga = intent.latest_charge
    return !carga ? null : typeof carga === 'string' ? carga : carga.id
  } catch (e) {
    console.error('stripe-webhook: cobrança da fatura', invoice.id, e)
    return null
  }
}

async function registrarFaturaPaga(stripe: Stripe, invoice: Stripe.Invoice): Promise<void> {
  const subId = assinaturaDaFatura(invoice)
  if (!subId || !invoice.amount_paid) return
  const sub = await stripe.subscriptions.retrieve(subId)
  if (sub.metadata?.tipo !== TIPO_PLANO_ALUNO) return
  const db = clienteAdmin()
  const assinatura = await garantirAssinatura(db, sub)
  if (!assinatura) return

  // O período que ESTA fatura pagou (a linha da fatura), não o atual da assinatura.
  const linha = invoice.lines?.data?.[0]?.period
  const inicio = linha?.start ? new Date(linha.start * 1000).toISOString() : assinatura.periodo_inicio
  const fim = linha?.end ? new Date(linha.end * 1000).toISOString() : assinatura.periodo_fim

  const { error } = await db.from('cobrancas_aluno').upsert(
    {
      assinatura_id: assinatura.id,
      professor_id: assinatura.professor_id,
      aluno_id: assinatura.aluno_id,
      periodo_inicio: inicio,
      periodo_fim: fim,
      valor_centavos: invoice.amount_paid,
      stripe_invoice_id: invoice.id,
      stripe_charge_id: await cobrancaDaFatura(stripe, invoice),
    },
    { onConflict: 'stripe_invoice_id', ignoreDuplicates: true },
  )
  if (error) throw new Error(`cobrancas_aluno: ${error.message}`)
}

/**
 * Renovação recusada encerra na hora (§5, "cobrança recusada"): cancela no
 * Stripe, para nenhuma nova tentativa cobrar um período que o aluno não teve.
 */
async function encerrarPorFalha(stripe: Stripe, invoice: Stripe.Invoice): Promise<void> {
  const subId = assinaturaDaFatura(invoice)
  if (!subId) return
  const sub = await stripe.subscriptions.retrieve(subId)
  if (sub.metadata?.tipo !== TIPO_PLANO_ALUNO) return
  if (!STATUS_ENCERRADOS.includes(sub.status)) await stripe.subscriptions.cancel(subId)
  const db = clienteAdmin()
  const { data } = await db.from('assinaturas_aluno').select('id').eq('stripe_subscription_id', subId).maybeSingle()
  if (data) await encerrarAssinatura(db, data.id, 'pagamento_recusado')
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Método não permitido.', { status: 405 })

  const assinaturaHeader = req.headers.get('stripe-signature')
  if (!assinaturaHeader) return new Response('Sem assinatura.', { status: 400 })

  const corpo = await req.text() // cru — a verificação é sobre os bytes exatos
  const stripe = clienteStripe()

  let evento: Stripe.Event
  try {
    evento = await stripe.webhooks.constructEventAsync(
      corpo,
      assinaturaHeader,
      Deno.env.get('STRIPE_WEBHOOK_SECRET')!,
      undefined,
      cryptoProvider,
    )
  } catch (e) {
    console.error('stripe-webhook: assinatura inválida', e)
    return new Response('Assinatura inválida.', { status: 400 })
  }

  try {
    switch (evento.type) {
      case 'checkout.session.async_payment_succeeded': {
        // Pix: o pagamento confirma depois que o checkout terminou.
        const sessao = evento.data.object as Stripe.Checkout.Session
        await creditarCompra(sessao)
        await registrarPacotePago(clienteAdmin(), stripe, sessao)
        break
      }
      case 'checkout.session.completed': {
        const sessao = evento.data.object as Stripe.Checkout.Session
        if (sessao.mode === 'payment') {
          await creditarCompra(sessao)
          await registrarPacotePago(clienteAdmin(), stripe, sessao)
          break
        }
        if (sessao.mode !== 'subscription' || !sessao.subscription) break
        const subId = typeof sessao.subscription === 'string' ? sessao.subscription : sessao.subscription.id
        // O objeto da sessão não traz a subscription inteira — buscamos o
        // estado atual em vez de confiar no payload parcial.
        const sub = await stripe.subscriptions.retrieve(subId)
        await sincronizarAssinatura(sub)
        break
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        await sincronizarAssinatura(evento.data.object as Stripe.Subscription)
        break
      }
      case 'invoice.paid': {
        await registrarFaturaPaga(stripe, evento.data.object as Stripe.Invoice)
        break
      }
      case 'invoice.payment_failed': {
        await encerrarPorFalha(stripe, evento.data.object as Stripe.Invoice)
        break
      }
      default:
        break // eventos não assinados no endpoint chegam aqui se alguém marcar demais — ignorar é correto
    }
  } catch (e) {
    console.error(`stripe-webhook: falha ao processar ${evento.type}`, e)
    // 500 → o Stripe reentrega com backoff; como a sincronização é
    // idempotente, a reentrega é segura.
    return new Response('Erro interno.', { status: 500 })
  }

  return new Response(JSON.stringify({ recebido: true }), {
    headers: { 'Content-Type': 'application/json' },
  })
})
