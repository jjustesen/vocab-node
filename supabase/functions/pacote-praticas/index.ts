// Deno Edge Function — o ALUNO logado compra um pacote de práticas avulsas
// (migration 0035). verify-jwt ligado, como tutor-aluno e aluno-assinaturas.
//
//   checkout → Checkout do Stripe de pagamento único, na conta da plataforma,
//              com a oferta atual do professor. Devolve a URL.
//
// O pacote NÃO entra aqui nem na página de volta: quem registra é o webhook
// (stripe-webhook), com o pagamento confirmado — na hora no cartão, alguns
// segundos depois no Pix. As formas de pagamento são as ligadas no painel do
// Stripe (sem `payment_method_types`), como em creditos-comprar.
import { createClient } from 'jsr:@supabase/supabase-js@2'
import { clienteAdmin } from '../_shared/cliente-admin.ts'
import { filtroDoProfessor } from '../_shared/conta-aluno.ts'
import { CORS_HEADERS, respostaErro, respostaJson } from '../_shared/cors.ts'
import { appUrlDaRequisicao, clienteStripe } from '../_shared/stripe.ts'
import { ofertaDoProfessor, TIPO_PACOTE, VALIDADE_DIAS } from '../_shared/pacote-praticas.ts'

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS })
  if (req.method !== 'POST') return respostaErro('Método não permitido.', 405)

  const autorizacao = req.headers.get('Authorization')
  if (!autorizacao) return respostaErro('Não autenticado.', 401)
  const dbAluno = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: autorizacao } },
    auth: { persistSession: false },
  })
  const { data: sessao } = await dbAluno.auth.getUser()
  const usuario = sessao.user
  if (!usuario?.email) return respostaErro('Sessão inválida ou expirada.', 401)

  const corpo = await req.json().catch(() => ({}))
  if (corpo?.acao !== 'checkout') return respostaErro('Ação desconhecida.')

  try {
    const db = clienteAdmin()
    // A mesma conta que o tutor usa (o professor escolhido no painel).
    const { data: conta } = await db
      .from('contas_aluno')
      .select('aluno_id, professor_id, alunos(nome, tutor_ativo, status), professores(nome)')
      .eq('user_id', usuario.id)
      .match(filtroDoProfessor(req))
      .order('criado_em')
      .limit(1)
      .maybeSingle()
    if (!conta) return respostaErro('Conta não encontrada.', 404)
    const aluno = conta.alunos as unknown as { nome: string; tutor_ativo: boolean; status: string } | null
    const professor = conta.professores as unknown as { nome: string } | null
    if (!aluno?.tutor_ativo || aluno.status !== 'ativo') {
      return respostaErro('O tutor não está ligado para você. Fale com seu professor.', 403)
    }

    const oferta = await ofertaDoProfessor(db, conta.professor_id as string)
    if (!oferta) return respostaErro('Seu professor não está vendendo práticas avulsas agora.', 409)

    const stripe = clienteStripe()
    // Um customer por login, o mesmo da assinatura (plano-venda).
    const { data: cliente } = await db.from('clientes_stripe').select('stripe_customer_id').eq('user_id', usuario.id).maybeSingle()
    let customer = cliente?.stripe_customer_id as string | undefined
    if (!customer) {
      const c = await stripe.customers.create({ email: usuario.email, name: aluno.nome, metadata: { user_id: usuario.id } })
      customer = c.id
      const { error } = await db.from('clientes_stripe').insert({ user_id: usuario.id, stripe_customer_id: customer })
      if (error) {
        // Outra aba criou junto: vale o que ficou gravado.
        const { data: gravado } = await db.from('clientes_stripe').select('stripe_customer_id').eq('user_id', usuario.id).single()
        customer = gravado?.stripe_customer_id ?? customer
      }
    }

    const metadata = {
      tipo: TIPO_PACOTE,
      aluno_id: conta.aluno_id as string,
      professor_id: conta.professor_id as string,
      praticas: String(oferta.praticas),
      user_id: usuario.id,
    }
    const base = appUrlDaRequisicao(req)
    const checkout = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer,
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'brl',
            unit_amount: oferta.precoCentavos,
            product_data: {
              name: `+${oferta.praticas} práticas com o tutor`,
              description: `Com ${professor?.nome ?? 'seu professor'}. Valem ${VALIDADE_DIAS} dias e entram depois das práticas do mês.`,
            },
          },
        },
      ],
      success_url: `${base}/painel/tutor?pacote=pago`,
      cancel_url: `${base}/painel/tutor`,
      metadata,
      payment_intent_data: { metadata },
    })
    return respostaJson({ url: checkout.url })
  } catch (e) {
    console.error('pacote-praticas:', e)
    return respostaErro(e instanceof Error ? e.message : 'Falha ao abrir o pagamento.', 502)
  }
})
