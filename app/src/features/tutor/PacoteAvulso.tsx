import { useEffect, useState } from 'react'
import { Loader2, PackagePlus } from 'lucide-react'
import { REAIS_POR_DOLAR, precoMinimoCentavos, reais, reaisDeCentavos, sobraPorAlunoCentavos, taxaDaPlataformaCentavos } from '@/lib/custo-ia'
import { useCustoMedioPacote, useOfertaPacote, useSalvarOfertaPacote } from './planosAluno'

/**
 * O pacote de práticas avulsas (migration 0035): quando o aluno usa as práticas
 * do mês (as que você libera ou as do plano), ele pode comprar mais na tela do
 * Tutor. O pacote vale 90 dias e o repasse desconta a IA que ele usou.
 */
export function PacoteAvulso() {
  const { data: oferta, isLoading } = useOfertaPacote()
  const { data: custoUsd, isFetching } = useCustoMedioPacote()
  const salvar = useSalvarOfertaPacote()
  const [praticas, setPraticas] = useState(10)
  const [preco, setPreco] = useState('')
  const [salvo, setSalvo] = useState(false)

  useEffect(() => {
    if (!oferta) return
    setPraticas(oferta.praticas)
    setPreco(String(oferta.preco_centavos / 100).replace('.', ','))
  }, [oferta])

  const iaMaxima = praticas * (custoUsd ?? 0) * REAIS_POR_DOLAR
  const minimo = precoMinimoCentavos(iaMaxima)
  const precoCentavos = Math.round(Number(preco.replace(',', '.')) * 100) || 0
  const abaixo = precoCentavos < minimo
  const vendendo = Boolean(oferta?.ativa)
  const podeSalvar = praticas >= 1 && precoCentavos > 0 && !abaixo && custoUsd !== undefined && !isFetching

  function aoSalvar(ativa: boolean) {
    setSalvo(false)
    salvar.mutate(
      { praticas, precoCentavos: precoCentavos || oferta?.preco_centavos || minimo, ativa },
      { onSuccess: () => setSalvo(true) },
    )
  }

  return (
    <section className="mt-8 rounded-3xl bg-white p-5">
      <div className="flex items-start gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-2xl bg-violet-100 text-violet-700">
          <PackagePlus className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="font-extrabold">Práticas avulsas</h2>
            {!isLoading && (
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${
                  vendendo ? 'bg-emerald-50 text-emerald-700' : 'bg-neutral-100 text-neutral-500'
                }`}
              >
                {vendendo ? 'vendendo' : 'não está vendendo'}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-sm text-neutral-500">
            Quando o aluno usa as práticas do mês, ele pode comprar um pacote na tela do Tutor. Vale para quem assina um
            plano e para os alunos que praticam pela sua liberação. O pacote vale 90 dias.
          </p>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-3 sm:max-w-sm">
        <label className="block text-sm font-bold">
          Práticas no pacote
          <input
            type="number"
            min={1}
            max={100}
            value={praticas}
            onChange={(e) => setPraticas(Math.max(1, Math.min(100, Number(e.target.value) || 1)))}
            className="mt-1 block w-full rounded-xl border border-neutral-200 px-3 py-2 font-normal"
          />
        </label>
        <label className="block text-sm font-bold">
          Preço
          <span className="mt-1 flex items-center rounded-xl border border-neutral-200 px-3">
            <span className="text-neutral-400">R$</span>
            <input
              inputMode="decimal"
              value={preco}
              onChange={(e) => setPreco(e.target.value.replace(/[^\d,.]/g, ''))}
              placeholder={String(minimo / 100)}
              className="w-full bg-transparent px-2 py-2 font-normal outline-none"
            />
          </span>
        </label>
      </div>

      <div className="mt-3 rounded-2xl bg-neutral-50 p-3 text-sm sm:max-w-sm">
        <Linha rotulo="IA máxima do pacote" valor={isFetching ? '…' : reais(iaMaxima)} />
        <Linha rotulo="Taxa da plataforma" valor={precoCentavos ? `− ${reaisDeCentavos(taxaDaPlataformaCentavos(precoCentavos))}` : '10%, mínimo R$ 6'} />
        <Linha rotulo="Sobra no pior caso" valor={precoCentavos ? reaisDeCentavos(sobraPorAlunoCentavos(precoCentavos, iaMaxima)) : '—'} />
        <p className={`mt-2 text-xs font-bold ${abaixo && precoCentavos ? 'text-rose-600' : 'text-violet-700'}`}>
          Preço mínimo: {reaisDeCentavos(minimo)}
          {abaixo && precoCentavos ? '. Suba o preço ou diminua as práticas.' : ''}
        </p>
        <p className="mt-1 text-[11px] text-neutral-400">
          A tarifa do cartão sai do repasse. O repasse cai quando o pacote vence ou, se o aluno usar tudo antes, um mês
          depois da compra.
        </p>
      </div>

      {salvar.error && <p className="mt-3 rounded-2xl bg-rose-50 px-4 py-2.5 text-sm font-medium text-rose-700">{salvar.error.message}</p>}

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => aoSalvar(true)}
          disabled={!podeSalvar || salvar.isPending}
          className="inline-flex items-center gap-2 rounded-full bg-neutral-900 px-5 py-2.5 text-sm font-bold text-white disabled:opacity-40"
        >
          {salvar.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
          {vendendo ? 'Salvar pacote' : 'Começar a vender'}
        </button>
        {vendendo && (
          <button
            type="button"
            onClick={() => aoSalvar(false)}
            disabled={salvar.isPending}
            className="rounded-full bg-neutral-100 px-4 py-2.5 text-sm font-bold text-neutral-700 disabled:opacity-40"
          >
            Parar de vender
          </button>
        )}
        {salvo && !salvar.isPending && <span className="text-xs font-bold text-emerald-700">Salvo.</span>}
      </div>
    </section>
  )
}

function Linha({ rotulo, valor }: { rotulo: string; valor: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-0.5">
      <span className="text-neutral-500">{rotulo}</span>
      <span className="shrink-0 font-bold">{valor}</span>
    </div>
  )
}
