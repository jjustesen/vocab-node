/**
 * Tipos do banco, espelhando supabase/migrations/0001_init.sql.
 *
 * Use `type`, nunca `interface`: o postgrest-js exige que cada Row satisfaça
 * `Record<string, unknown>`, e interfaces não ganham index signature implícita
 * em TypeScript. Com `interface` o cliente inteiro degrada para `never`.
 *
 * Escritos à mão por enquanto. Quando o schema estabilizar, gere com:
 *   npx supabase gen types typescript --project-id <id> > src/types/db.ts
 * e apague este arquivo — não mantenha as duas fontes.
 */

export type PlanoTipo = 'gratuito' | 'pro' | 'ilimitado'
export type AlunoStatus = 'ativo' | 'arquivado'
export type NivelCefr = 'A1' | 'A2' | 'B1' | 'B2' | 'C1'
export type AulaStatus = 'agendada' | 'realizada' | 'cancelada' | 'falta'
export type MaterialTipo = 'pdf' | 'docx' | 'imagem' | 'audio' | 'texto'
export type AtividadeStatus = 'rascunho' | 'publicada' | 'arquivada'
export type PagamentoStatus = 'pendente' | 'pago'
export type QuestaoTipo =
  | 'multipla_escolha'
  | 'lacuna'
  | 'ordenar_palavras'
  | 'ligar_colunas'
  | 'verdadeiro_falso'
  | 'resposta_curta'
  | 'pronuncia'
  | 'ordenar_audio'

export type Professor = {
  id: string
  nome: string
  foto_url: string | null
  plano: PlanoTipo
  /** Aluno só entra na chamada depois que o professor admite (0018). */
  sala_de_espera: boolean
  /** Preferências do tutor (0024): valem para todos os alunos do professor. */
  tutor_voz_natural: boolean
  tutor_escuta_automatica: boolean
  /** Sessões por aluno por mês (1–200): a única trava de uso do tutor (0028). */
  tutor_sessoes_mes: number
  criado_em: string
}

/** Espelho do estado no Stripe (migration 0008). Só o webhook escreve. */
export type Assinatura = {
  professor_id: string
  stripe_customer_id: string | null
  stripe_subscription_id: string | null
  plano: PlanoTipo
  status: string
  periodo_fim: string | null
  cancela_no_fim: boolean
  atualizado_em: string
}

export type Aluno = {
  /** 'loja': entrou comprando um plano (0033) e fica fora do limite de alunos. */
  origem?: 'professor' | 'loja'
  id: string
  professor_id: string
  nome: string
  email: string | null
  telefone: string | null
  nivel_cefr: NivelCefr | null
  valor_mensal: number | null
  dia_semana: number | null
  horario: string | null
  observacoes: string | null
  status: AlunoStatus
  /** O aluno vê o menu Tutor (0024). Só liga com `tutor_acesso`, sem limite de alunos (0028) — o trigger confere. */
  tutor_ativo: boolean
  criado_em: string
}

export type ContaAluno = {
  id: string
  aluno_id: string
  professor_id: string
  user_id: string
  email: string
  criado_em: string
  ultimo_login: string | null
}

export type ConviteAluno = {
  id: string
  aluno_id: string
  token_hash: string
  expira_em: string
  usado_em: string | null
  criado_em: string
}

/**
 * Link de cadastro do professor (0019_link_de_cadastro.sql) — um por
 * professor, uso múltiplo, 24h. `expira_em`/`criado_em` são fixados por
 * trigger no banco; o front só manda `token_hash`.
 */
export type LinkCadastro = {
  id: string
  professor_id: string
  token_hash: string
  expira_em: string
  criado_em: string
}

export type EventoAcessoTipo = 'conta_criada' | 'acesso_resetado' | 'email_alterado'

export type EventoAcessoAluno = {
  id: string
  aluno_id: string
  tipo: EventoAcessoTipo
  email_antigo: string | null
  email_novo: string | null
  criado_em: string
}

/**
 * Sala de vídeo do aluno (LiveKit) — uma por aluno, estável no tempo. Ver o
 * cabeçalho de 0012_salas_livekit.sql para o porquê de não ser por aula.
 */
export type Sala = {
  id: string
  /** Null nas salas de turma — ver o check `sala_de_um_ou_de_turma` (0015). */
  aluno_id: string | null
  /** Null nas salas 1:1. Exatamente um dos dois é preenchido. */
  turma_id: string | null
  professor_id: string
  /** sha256 — é por ele que `sala-entrar` acha a sala. */
  token_hash: string
  /**
   * O token em claro, para reexibir o link (ver 0013_sala_token_visivel.sql).
   * Null nas salas criadas antes dessa migration.
   */
  token: string | null
  criada_em: string
}

/**
 * Quem está batendo na porta da sala (0018). Uma linha por pessoa por sala;
 * apagada quando o token é entregue.
 */
export type SalaEspera = {
  sala_id: string
  /** A identidade do LiveKit — `aluno-<id>`. */
  participante_id: string
  nome: string
  status: 'pendente' | 'admitido' | 'recusado'
  pedido_em: string
  /** Renovado a cada consulta de quem espera — quem fechou a aba para de renovar. */
  visto_em: string
}

/**
 * Turma — a aula em grupo (migration 0015). `turmas_alunos` diz quem é
 * esperado, e essa lista é o controle de acesso do link, não só organização.
 */
export type Turma = {
  id: string
  professor_id: string
  nome: string
  criada_em: string
}

export type TurmaAluno = {
  turma_id: string
  aluno_id: string
}

/**
 * O que é da turma (migration 0020): item que todos os membros receberam.
 * Exatamente um dos três ids vem preenchido.
 */
export type TurmaConteudo = {
  id: string
  turma_id: string
  trilha_id: string | null
  atividade_id: string | null
  material_id: string | null
  /** Lição do tutor liberada para a turma (0029). */
  licao_tutor_id: string | null
  criado_em: string
}

export type Aula = {
  id: string
  aluno_id: string
  data_hora: string
  duracao_min: number
  status: AulaStatus
  anotacao: string | null
  /**
   * Carimbo das aulas criadas juntas por "repetir semanalmente" (RF-42).
   * Null em aula avulsa. Só dá o vínculo — cada ocorrência segue editável
   * sozinha (ver 0007_aulas_serie.sql).
   */
  serie_id: string | null
  criada_em: string
}

/**
 * O documento escrito ao vivo durante a aula (migration 0014).
 *
 * `blocos` é o array de `Bloco` de `features/sala/documento.ts` — aquele
 * arquivo é a fonte do formato, este tipo só diz que é json.
 */
export type DocumentoAula = {
  id: string
  aula_id: string
  aluno_id: string
  professor_id: string
  blocos: unknown
  criado_em: string
  atualizado_em: string
}

export type Pagamento = {
  id: string
  aluno_id: string
  referencia_mes: string
  valor: number
  status: PagamentoStatus
  pago_em: string | null
}

/**
 * O ARQUIVO, do professor. Quem tem acesso está em `materiais_alunos` — a
 * coluna `aluno_id` saiu em 0016 justamente para não haver duas respostas
 * para "quem tem este material".
 */
export type Material = {
  id: string
  professor_id: string
  aula_id: string | null
  tipo: MaterialTipo
  nome: string
  storage_path: string | null
  texto: string | null
  criado_em: string
  /** Pasta do acervo (0017). Nulo = raiz. Não tem relação com acesso. */
  pasta_id: string | null
}

/**
 * Uma prateleira do acervo — "Livro 1", "Provas" (0017).
 *
 * Organiza, não dá acesso: quem tem cada material continua sendo assunto
 * exclusivo de `materiais_alunos`.
 */
export type PastaMaterial = {
  id: string
  professor_id: string
  nome: string
  criada_em: string
}

/** Quem tem acesso a um material (0016). */
export type MaterialAluno = {
  material_id: string
  aluno_id: string
  criado_em: string
}

export type Atividade = {
  id: string
  professor_id: string
  material_id: string | null
  titulo: string
  nivel: NivelCefr
  habilidades: string[]
  foco: string | null
  status: AtividadeStatus
  origem_ia: boolean
  criada_em: string
}

export type Atribuicao = {
  id: string
  atividade_id: string
  aluno_id: string
  trilha_etapa_id: string | null
  /** De onde veio: preenchido quando a atribuição nasceu pelo link aberto (0010). */
  link_aberto_id: string | null
  token_hash: string
  tentativa: number
  prazo: string | null
  enviada_em: string
  iniciada_em: string | null
  concluida_em: string | null
  revogada_em: string | null
}

/**
 * Link aberto da atividade (0010_link_aberto.sql) — um por atividade.
 * Cadastro liberado até `cadastro_expira_em` (geração + 12h); depois o link
 * segue valendo só como acesso para quem já tem conta.
 */
export type LinkAberto = {
  id: string
  atividade_id: string
  professor_id: string
  token_hash: string
  cadastro_expira_em: string
  criado_em: string
}

/**
 * Trilhas (PRD §6.9-B). Repare no que NÃO existe aqui: nenhuma coluna de
 * "etapa liberada" ou "etapa atual". Atribuir a trilha cria as atribuições de
 * todas as etapas de uma vez, e a etapa atual é derivada na leitura — a
 * primeira sem `concluida_em`. É isso que torna impossível o aluno ficar
 * travado esperando liberação (RF-132).
 */
export type Trilha = {
  id: string
  professor_id: string
  nome: string
  nivel: NivelCefr
  descricao: string | null
  criada_em: string
  /** Como o aluno percorre os passos de um módulo (0030). */
  navegacao: TrilhaNavegacao
  /** Numa trilha em sequência, o aluno pode trocar para a visão por abas. */
  permite_abas: boolean
  /** Quando cada módulo abre (0030). */
  liberacao: TrilhaLiberacao
  liberacao_dias: number
  /** Nota mínima (0–100) para a atividade contar como concluída; null = basta terminar. */
  nota_minima: number | null
}

export type TrilhaNavegacao = 'sequencia' | 'sugerida' | 'abas'
export type TrilhaLiberacao = 'tudo' | 'progresso' | 'periodo' | 'progresso_e_periodo'

export type TrilhaModulo = {
  id: string
  trilha_id: string
  ordem: number
  titulo: string
  criado_em: string
}

/**
 * Um PASSO da trilha (o nome da tabela ficou de antes da 0030). Exatamente um
 * de `atividade_id`, `material_id` e `licao_tutor_id` vem preenchido.
 */
export type TrilhaEtapa = {
  id: string
  trilha_id: string
  modulo_id: string
  atividade_id: string | null
  material_id: string | null
  licao_tutor_id: string | null
  opcional: boolean
  ordem: number
}

export type TipoDePasso = 'atividade' | 'material' | 'tutor'

export function tipoDoPasso(e: Pick<TrilhaEtapa, 'atividade_id' | 'material_id'>): TipoDePasso {
  return e.atividade_id ? 'atividade' : e.material_id ? 'material' : 'tutor'
}

export type PassoConcluido = {
  aluno_id: string
  etapa_id: string
  trilha_id: string
  concluida_em: string
  percentual: number | null
}

export type TrilhaAlunoStatus = 'ativa' | 'pausada' | 'concluida'

export type TrilhaAluno = {
  id: string
  trilha_id: string
  aluno_id: string
  status: TrilhaAlunoStatus
  iniciada_em: string
  concluida_em: string | null
}

export type Par = { esquerda: string; direita: string }

/**
 * Linha de `questoes` no banco. Não confundir com `Questao` de
 * types/questao.ts (o contrato de saída da IA, sem id/atividade_id/ordem,
 * e com opcoes/pares sempre array — nunca null). Aqui refletimos o jsonb tal
 * como o Postgres devolve, que pode vir null.
 */
export type QuestaoRow = {
  id: string
  atividade_id: string
  ordem: number
  tipo: QuestaoTipo
  /** Comando em pt-BR, separado da frase-alvo (migration 0011). Null nas questões antigas. */
  instrucao: string | null
  enunciado: string
  opcoes: string[] | null
  resposta_correta: string
  respostas_aceitas: string[]
  pares: Par[] | null
  explicacao: string
  /** TTS de `ordenar_audio`, gerado ao salvar. Nulo nos demais tipos, ou se a geração falhou. */
  audio_path: string | null
}

export type Resposta = {
  id: string
  atribuicao_id: string
  questao_id: string
  valor: string
  correta: boolean
  /** 0–100, só em `pronuncia`; nos demais tipos `correta` é a única verdade. */
  pontuacao: number | null
  /** Gravação do aluno em `pronuncia`, no bucket `audio-respostas`. */
  audio_path: string | null
  tempo_ms: number | null
  respondida_em: string
  /** Resultado de antes de o aluno refazer o erro (0023); nulo se nunca refez. */
  correta_na_primeira: boolean | null
}

/** Beta fechado do tutor (0024): só existe a linha de quem foi liberado à mão. O professor só lê. */
export type TutorAcesso = {
  professor_id: string
  /** Sem uso desde 0028: não há mais limite de alunos nem teto do beta para as sessões. */
  max_alunos: number
  /** Sem uso desde 0028: vale só o `tutor_sessoes_mes` do professor. */
  max_sessoes_mes: number
  observacao: string | null
  liberado_em: string
}

/** O `Resumo` do controlador do tutor (poc-tutor/src/tipos.ts): frases e habilidades. */
export type ResumoTutor = {
  autonomos: string[]
  comAjuda: string[]
  pendentes: string[]
  paraRevisar: string[]
  recuperadas: string[]
}

/**
 * Lição do tutor. `roteiro` é o `Roteiro` de poc-tutor/src/tipos.ts.
 * `professor_id` nulo = biblioteca global (só leitura); preenchido = do professor (0025).
 */
export type TutorLicao = {
  id: string
  professor_id: string | null
  gerada_por_ia: boolean
  titulo: string
  descricao: string | null
  nivel_cefr: NivelCefr | null
  roteiro: unknown
  falas_gravadas: string[]
  /** Somado a cada gravação (0026); as gravadas antes disso não entram. */
  custo_audios_usd: number
  ordem: number
  publicada: boolean
  criado_em: string
  atualizado_em: string
}

/** Uma linha = a lição está liberada para o aluno. */
export type TutorLicaoAluno = {
  aluno_id: string
  licao_id: string
  criado_em: string
}

/**
 * Uma prática do aluno, ou um teste do professor (`teste`, sem aluno — 0025).
 * `concluida_em` nulo = saiu antes do fim. Só a função escreve.
 */
export type TutorSessao = {
  id: string
  aluno_id: string | null
  teste: boolean
  professor_id: string
  licao_id: string
  iniciada_em: string
  concluida_em: string | null
  resumo: ResumoTutor | null
  gasto: Record<string, { entrada: number; saida: number }>
  custo_usd: number
  chamadas: number
}

/** Campos com default no banco viram opcionais no insert. */
type Insert<T, Obrigatorios extends keyof T> = Pick<T, Obrigatorios> &
  Partial<Omit<T, Obrigatorios>>

export type AlunoInsert = Insert<Aluno, 'professor_id' | 'nome'>
export type AlunoUpdate = Partial<Omit<Aluno, 'id' | 'professor_id' | 'criado_em'>>

/**
 * `Relationships` é exigido pelo postgrest-js. Fica vazio porque ainda não
 * usamos select aninhado — quando usar, gere os tipos pela CLI do Supabase.
 */
type Tabela<Row, Ins, Upd> = { Row: Row; Insert: Ins; Update: Upd; Relationships: [] }

// ── Créditos e plano do aluno (0031) ────────────────────────────────────────

export type Creditos = { professor_id: string; saldo: number; atualizado_em: string }

export type TipoDeMovimento = 'compra' | 'bonus' | 'reserva' | 'consumo' | 'estorno' | 'ajuste'
export type OrigemDoMovimento = 'stripe' | 'sessao' | 'teste' | 'falas' | 'licao' | 'manual'

export type CreditoMovimento = {
  id: string
  professor_id: string
  tipo: TipoDeMovimento
  origem: OrigemDoMovimento
  /** + entrou, - saiu (reais). */
  valor: number
  saldo_depois: number
  reservado: number | null
  ref: string | null
  descricao: string
  criado_em: string
  acertado_em: string | null
}

export type PlanoAluno = {
  id: string
  professor_id: string
  nome: string
  descricao: string | null
  preco_centavos: number
  praticas_mes: number
  aceitando: boolean
  stripe_product_id: string | null
  stripe_price_id: string | null
  criado_em: string
  atualizado_em: string
  /** O link de venda: /p/:slug (0033). */
  slug: string
  mostrar_no_painel: boolean
}

export type AssinaturaAluno = {
  id: string
  plano_id: string
  professor_id: string
  aluno_id: string
  status: 'ativa' | 'encerrada'
  cancela_no_fim: boolean
  motivo_cancelamento: string | null
  periodo_inicio: string
  periodo_fim: string
  preco_centavos: number
  praticas_mes: number
  praticas_extra: number
  pago_por: 'aluno' | 'professor'
  forma: 'stripe' | 'creditos'
  encerrada_em: string | null
  motivo_encerramento: 'cancelada' | 'pagamento_recusado' | 'sem_creditos' | 'professor' | null
  criado_em: string
}

export type CobrancaAluno = {
  id: string
  /** Uma cobrança é de uma assinatura OU de um pacote de práticas (0035). */
  assinatura_id: string | null
  pacote_id: string | null
  professor_id: string
  aluno_id: string
  periodo_inicio: string
  periodo_fim: string
  valor_centavos: number
  tarifa_centavos: number | null
  taxa_centavos: number | null
  custo_ia_centavos: number | null
  estorno_centavos: number
  repasse_centavos: number | null
  status: 'aguardando' | 'transferido' | 'sem_conta' | 'negativo' | 'estornado'
  repassado_em: string | null
}

/** O pacote de práticas avulsas que o professor vende (0035). Escrita só pela RPC. */
export type OfertaPacotePraticas = {
  professor_id: string
  praticas: number
  preco_centavos: number
  ativa: boolean
  atualizado_em: string
}

/** Um pacote que o aluno comprou: vale 90 dias, entra depois do limite do mês. */
export type PacotePraticas = {
  id: string
  professor_id: string
  aluno_id: string
  praticas: number
  valor_centavos: number
  comprado_em: string
  valido_ate: string
  stripe_checkout_session_id: string
}

export type PlanoAlunoTrilha = { plano_id: string; trilha_id: string }

/** Linha de `tutor_custo_das_licoes`: estimativa por sessão, em dólar. */
export type CustoDaLicao = {
  licao_id: string
  itens: number
  sessoes: number
  mediana_usd: number | null
  p90_usd: number | null
  estimativa_usd: number
  /** 'sessoes': média de 5+ sessões reais em 30 dias. 'inicial': pelo tamanho da lição. */
  fonte: 'sessoes' | 'inicial'
}

/** O que `copiar_dados_do_aluno` devolve: quantas linhas entraram no destino. */
export type ResumoDaCopia = {
  tarefas: number
  respostas: number
  trilhas: number
  turmas: number
  materiais: number
  aulas: number
  pagamentos: number
}

export type Database = {
  public: {
    Tables: {
      professores: Tabela<Professor, Insert<Professor, 'id' | 'nome'>, Partial<Professor>>
      alunos: Tabela<Aluno, AlunoInsert, AlunoUpdate>
      contas_aluno: Tabela<
        ContaAluno,
        Insert<ContaAluno, 'aluno_id' | 'professor_id' | 'user_id' | 'email'>,
        Partial<ContaAluno>
      >
      aulas: Tabela<Aula, Insert<Aula, 'aluno_id' | 'data_hora'>, Partial<Aula>>
      salas: Tabela<Sala, Insert<Sala, 'professor_id' | 'token_hash'>, Partial<Sala>>
      sala_espera: Tabela<
        SalaEspera,
        Insert<SalaEspera, 'sala_id' | 'participante_id' | 'nome'>,
        Partial<SalaEspera>
      >
      turmas: Tabela<Turma, Insert<Turma, 'professor_id' | 'nome'>, Partial<Turma>>
      turmas_alunos: Tabela<TurmaAluno, TurmaAluno, Partial<TurmaAluno>>
      turmas_conteudos: Tabela<TurmaConteudo, Insert<TurmaConteudo, 'turma_id'>, Partial<TurmaConteudo>>
      documentos_aula: Tabela<
        DocumentoAula,
        Insert<DocumentoAula, 'aula_id' | 'aluno_id' | 'professor_id'>,
        Partial<DocumentoAula>
      >
      pagamentos: Tabela<
        Pagamento,
        Insert<Pagamento, 'aluno_id' | 'referencia_mes' | 'valor'>,
        Partial<Pagamento>
      >
      convites_aluno: Tabela<ConviteAluno, Insert<ConviteAluno, 'aluno_id' | 'token_hash' | 'expira_em'>, Partial<ConviteAluno>>
      links_cadastro: Tabela<LinkCadastro, Insert<LinkCadastro, 'professor_id' | 'token_hash'>, Partial<LinkCadastro>>
      eventos_acesso_aluno: Tabela<
        EventoAcessoAluno,
        Insert<EventoAcessoAluno, 'aluno_id' | 'tipo'>,
        Partial<EventoAcessoAluno>
      >
      materiais: Tabela<Material, Insert<Material, 'professor_id' | 'tipo' | 'nome'>, Partial<Material>>
      pastas_materiais: Tabela<
        PastaMaterial,
        Insert<PastaMaterial, 'professor_id' | 'nome'>,
        Partial<PastaMaterial>
      >
      materiais_alunos: Tabela<
        MaterialAluno,
        Insert<MaterialAluno, 'material_id' | 'aluno_id'>,
        Partial<MaterialAluno>
      >
      atividades: Tabela<
        Atividade,
        Insert<Atividade, 'professor_id' | 'titulo' | 'nivel'>,
        Partial<Atividade>
      >
      atribuicoes: Tabela<
        Atribuicao,
        Insert<Atribuicao, 'atividade_id' | 'aluno_id' | 'token_hash'>,
        Partial<Atribuicao>
      >
      links_abertos: Tabela<
        LinkAberto,
        Insert<LinkAberto, 'atividade_id' | 'professor_id' | 'token_hash' | 'cadastro_expira_em'>,
        Partial<LinkAberto>
      >
      questoes: Tabela<
        QuestaoRow,
        Insert<QuestaoRow, 'atividade_id' | 'ordem' | 'tipo' | 'enunciado' | 'resposta_correta' | 'explicacao'>,
        Partial<QuestaoRow>
      >
      respostas: Tabela<
        Resposta,
        Insert<Resposta, 'atribuicao_id' | 'questao_id' | 'valor' | 'correta'>,
        Partial<Resposta>
      >
      trilhas: Tabela<Trilha, Insert<Trilha, 'professor_id' | 'nome' | 'nivel'>, Partial<Trilha>>
      trilha_etapas: Tabela<
        TrilhaEtapa,
        Insert<TrilhaEtapa, 'trilha_id' | 'ordem'>,
        Partial<TrilhaEtapa>
      >
      trilha_modulos: Tabela<
        TrilhaModulo,
        Insert<TrilhaModulo, 'trilha_id' | 'ordem' | 'titulo'>,
        Partial<TrilhaModulo>
      >
      trilha_alunos: Tabela<
        TrilhaAluno,
        Insert<TrilhaAluno, 'trilha_id' | 'aluno_id'>,
        Partial<TrilhaAluno>
      >
      tutor_acesso: Tabela<TutorAcesso, never, never>
      tutor_licoes: Tabela<
        TutorLicao,
        Insert<TutorLicao, 'titulo' | 'roteiro' | 'professor_id'>,
        Partial<Omit<TutorLicao, 'id' | 'professor_id' | 'criado_em'>>
      >
      tutor_licoes_alunos: Tabela<TutorLicaoAluno, Insert<TutorLicaoAluno, 'aluno_id' | 'licao_id'>, never>
      tutor_sessoes: Tabela<TutorSessao, never, never>
      creditos: Tabela<Creditos, never, never>
      creditos_movimentos: Tabela<CreditoMovimento, never, never>
      planos_aluno: Tabela<PlanoAluno, never, never>
      planos_aluno_trilhas: Tabela<PlanoAlunoTrilha, never, never>
      assinaturas_aluno: Tabela<AssinaturaAluno, never, never>
      cobrancas_aluno: Tabela<CobrancaAluno, never, never>
      ofertas_pacote_praticas: Tabela<OfertaPacotePraticas, never, never>
      pacotes_praticas: Tabela<PacotePraticas, never, never>
    }
    // Sem tipar views aqui: `from()` de tabela ainda não registrada cai neste
    // Record e devolve `never` (planos/api.ts depende disso). A view
    // trilha_passos_concluidos é lida com cast para `PassoConcluido`.
    Views: Record<string, never>
    Functions: {
      cadastrar_perfil_professor: { Args: { p_nome: string }; Returns: undefined }
      /** Desloca uma série de aulas no tempo — ver 0007_aulas_serie.sql. */
      mover_aulas_da_serie: {
        Args: {
          p_serie_id: string
          /** ISO; null = a série toda. */
          p_a_partir_de: string | null
          p_delta_segundos: number
          /** null = mantém a duração de cada aula. */
          p_duracao_min: number | null
        }
        Returns: number
      }
      /** Copia tarefas, respostas, vínculos, aulas e pagamentos — ver 0021_copiar_dados_do_aluno.sql. */
      copiar_dados_do_aluno: {
        Args: { p_origem: string; p_destino: string }
        Returns: ResumoDaCopia
      }
      /** Acerta reservas vencidas e devolve o saldo do professor logado (0031). */
      meus_creditos: { Args: Record<string, never>; Returns: number }
      tutor_custo_das_licoes: { Args: { p_licoes: string[] }; Returns: CustoDaLicao[] }
      custo_medio_por_pratica_usd: { Args: { p_trilhas: string[] }; Returns: number }
      /** Custo médio de uma prática nas lições que o professor usa (0035). */
      custo_medio_pacote_usd: { Args: Record<string, never>; Returns: number }
      /** Recusa preço abaixo do mínimo ('preco_abaixo_do_minimo', DETAIL = mínimo em centavos). */
      salvar_oferta_pacote: { Args: { p_praticas: number; p_preco_centavos: number; p_ativa: boolean }; Returns: undefined }
      /** Cria (p_id null) ou edita; recusa preço abaixo do mínimo ('preco_abaixo_do_minimo', DETAIL = mínimo em centavos). */
      salvar_plano_aluno: {
        Args: {
          p_id: string | null
          p_nome: string
          p_descricao: string
          p_preco_centavos: number
          p_praticas_mes: number
          p_aceitando: boolean
          p_trilhas: string[]
        }
        Returns: string
      }
    }
    Enums: Record<string, never>
    CompositeTypes: Record<string, never>
  }
}
