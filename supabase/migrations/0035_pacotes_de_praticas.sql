-- ============================================================================
-- 0035 — Pacotes de práticas avulsas que o ALUNO compra
-- ============================================================================
--
-- O aluno usou as práticas do mês (o limite do professor, ou o do plano) e quer
-- continuar. O professor oferece um pacote ("+10 práticas por R$ 25") e o aluno
-- paga na hora, num Checkout de pagamento único (função pacote-praticas).
--
-- Regras:
--   - Primeiro se gasta o limite do mês; o pacote só entra depois.
--   - O pacote vale 90 dias a partir do pagamento. O que sobrar depois disso
--     se perde.
--   - Quem pagou a IA foi o aluno: a sessão do pacote NÃO reserva créditos do
--     professor. O custo de IA real dela é descontado do repasse do pacote,
--     como nas assinaturas (e fica fora do repasse da assinatura, se houver).
--   - O repasse do pacote sai quando ele vence (90 dias) ou, se o aluno usar
--     tudo antes, um mês depois da compra (o mesmo prazo das assinaturas).
--
-- A oferta mora numa tabela própria, escrita só pela RPC: é ela que confere o
-- preço mínimo, como `salvar_plano_aluno` (0031).
-- ============================================================================

-- ── A oferta do professor ───────────────────────────────────────────────────

create table ofertas_pacote_praticas (
  professor_id    uuid        primary key references professores (id) on delete cascade,
  praticas        smallint    not null check (praticas between 1 and 100),
  preco_centavos  int         not null check (preco_centavos between 100 and 100000),
  ativa           boolean     not null default true,
  atualizado_em   timestamptz not null default now()
);

alter table ofertas_pacote_praticas enable row level security;
create policy prof_le_propria on ofertas_pacote_praticas for select using (professor_id = auth.uid());

-- Custo médio de uma prática nas lições que este professor usa: as dele e as
-- da biblioteca que ele liberou para algum aluno. Sem nenhuma, zero.
create or replace function public.custo_medio_pacote_usd()
returns numeric
language sql
stable
security definer
set search_path = public
as $$
  select coalesce(avg(c.estimativa_usd), 0)
    from tutor_custo_das_licoes(array(
      select l.id from tutor_licoes l where l.professor_id = auth.uid()
      union
      select la.licao_id
        from tutor_licoes_alunos la
        join alunos a on a.id = la.aluno_id
       where a.professor_id = auth.uid()
    )) c
$$;

revoke all on function public.custo_medio_pacote_usd() from public, anon;
grant execute on function public.custo_medio_pacote_usd() to authenticated;

-- Salva a oferta. Preço mínimo: o mesmo cálculo do plano (taxa de 10%, mínimo
-- R$ 6, cobrindo a IA de todas as práticas do pacote).
create or replace function public.salvar_oferta_pacote(p_praticas int, p_preco_centavos int, p_ativa boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_professor uuid := auth.uid();
  v_minimo int;
begin
  if v_professor is null then
    raise exception 'nao_autenticado';
  end if;
  v_minimo := preco_minimo_centavos(p_praticas * custo_medio_pacote_usd() * cotacao_dolar());
  if p_ativa and p_preco_centavos < v_minimo then
    raise exception 'preco_abaixo_do_minimo' using detail = v_minimo::text;
  end if;
  insert into ofertas_pacote_praticas (professor_id, praticas, preco_centavos, ativa)
  values (v_professor, p_praticas, p_preco_centavos, p_ativa)
  on conflict (professor_id) do update
    set praticas = excluded.praticas, preco_centavos = excluded.preco_centavos,
        ativa = excluded.ativa, atualizado_em = now();
end;
$$;

revoke all on function public.salvar_oferta_pacote(int, int, boolean) from public, anon;
grant execute on function public.salvar_oferta_pacote(int, int, boolean) to authenticated;

-- ── Os pacotes comprados ────────────────────────────────────────────────────

create table pacotes_praticas (
  id                          uuid        primary key default gen_random_uuid(),
  professor_id                uuid        not null references professores (id) on delete cascade,
  aluno_id                    uuid        not null references alunos (id) on delete cascade,
  praticas                    smallint    not null check (praticas > 0),
  valor_centavos              int         not null,
  comprado_em                 timestamptz not null default now(),
  valido_ate                  timestamptz not null,
  -- A chave da idempotência: o webhook pode chegar duas vezes (e, no Pix, em
  -- dois eventos diferentes).
  stripe_checkout_session_id  text        not null unique
);

create index pacotes_praticas_aluno_idx on pacotes_praticas (aluno_id, valido_ate);

alter table pacotes_praticas enable row level security;
create policy prof_le_proprios on pacotes_praticas for select using (professor_id = auth.uid());

-- A sessão que gastou uma prática do pacote.
alter table tutor_sessoes add column pacote_id uuid references pacotes_praticas (id) on delete set null;
create index tutor_sessoes_pacote_idx on tutor_sessoes (pacote_id) where pacote_id is not null;

-- ── O repasse do pacote ─────────────────────────────────────────────────────
--
-- Uma cobrança é de uma assinatura OU de um pacote.

alter table cobrancas_aluno alter column assinatura_id drop not null;
alter table cobrancas_aluno add column pacote_id uuid unique references pacotes_praticas (id) on delete cascade;
alter table cobrancas_aluno add constraint cobranca_de_assinatura_ou_pacote
  check ((assinatura_id is null) <> (pacote_id is null));

-- ── Gastar uma prática do pacote ────────────────────────────────────────────
--
-- Abre a sessão já presa ao pacote que vence primeiro e ainda tem prática.
-- Devolve o id da sessão, ou null se não há pacote com saldo. Trava os pacotes
-- do aluno: duas aulas abertas ao mesmo tempo não gastam a mesma prática.
-- Usou a última: o repasse sai um mês depois da compra, sem esperar os 90 dias.
create or replace function public.usar_pacote_praticas(p_aluno uuid, p_professor uuid, p_licao text)
returns uuid
language plpgsql
security definer
set search_path = public
as $$
declare
  v_pacote pacotes_praticas;
  v_sessao uuid;
begin
  perform 1 from pacotes_praticas
   where aluno_id = p_aluno and professor_id = p_professor and valido_ate > now()
     for update;

  select p.* into v_pacote
    from pacotes_praticas p
   where p.aluno_id = p_aluno and p.professor_id = p_professor and p.valido_ate > now()
     and (select count(*) from tutor_sessoes s where s.pacote_id = p.id) < p.praticas
   order by p.valido_ate, p.comprado_em
   limit 1;
  if not found then
    return null;
  end if;

  insert into tutor_sessoes (aluno_id, professor_id, licao_id, teste, pacote_id)
  values (p_aluno, p_professor, p_licao, false, v_pacote.id)
  returning id into v_sessao;

  if (select count(*) from tutor_sessoes where pacote_id = v_pacote.id) >= v_pacote.praticas then
    update cobrancas_aluno
       set periodo_fim = least(periodo_fim, greatest(now() + interval '1 day', v_pacote.comprado_em + interval '1 month'))
     where pacote_id = v_pacote.id and status = 'aguardando';
  end if;
  return v_sessao;
end;
$$;

revoke all on function public.usar_pacote_praticas(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.usar_pacote_praticas(uuid, uuid, text) to service_role;
