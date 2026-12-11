# JGates: usar com agentes de IA

O JGates não hospeda um agente. Ele dá a um agente (ou a um script de CI) contratos estáveis e evidências: um plano que se revisa, um resultado vinculado ao estado do código e um resumo seguro das falhas. Os limites de tentativas, de tempo e de custo ficam na orquestração externa.

## O ciclo

1. O agente pede o plano e o resultado em saída estruturada.
2. Recebe as falhas, as evidências, os arquivos e o comando para reproduzir.
3. Corrige o código no workspace ou no branch apropriado.
4. Executa de novo e recebe um resultado vinculado ao estado novo.
5. Para quando os requisitos estão satisfeitos ou o orçamento do agente acaba.

```bash
jgates plan --json
```

```bash
jgates run --no-interactive --json --events-jsonl events.jsonl
```

Regras da automação: `--no-interactive` nunca espera por entrada (um dado que falta vira erro estruturado com a instrução de correção); `--json` imprime exatamente um documento no stdout, com o progresso humano no stderr; `--events-jsonl` grava os eventos em um arquivo separado, com `runId`, `sequence` e `type`. O código de saída diz a decisão: 0 aprovado, 1 reprovado, 2 incompleto, 3 uso ou configuração inválida, 4 erro interno, 130 cancelado (veja [primeiros passos](getting-started.pt-BR.md)).

Sem `--json`, use `--plain`: uma linha por etapa, sem cores nem animação, e um aviso por minuto enquanto uma etapa longa (a ponte do quality gate) roda, para o agente saber que não travou. É o padrão quando a saída não é um terminal, com `NO_COLOR` ou em CI; `--pretty` força o modo com cores.

## Contexto para o agente

```bash
jgates report <runId> --agent-context
```

Todo run também grava esse resumo em `agent-context.md`, na pasta do run (a saída em texto mostra o caminho em "Para corrigir"; no JSON, a pasta é `runDir`). É o arquivo para o agente ler e corrigir; o `result.json` ao lado é o resultado completo.

O comando (e o botão "Copiar para o agente" da interface, que usa a mesma função) gera um resumo em texto: a instrução de política congelada, a decisão, o que ficou incompleto ou reduzido, as etapas, as métricas, os achados com arquivo e linha e a seção "Como reproduzir". Esse resumo:

- tem o mascaramento aplicado: nenhum valor de segredo ou de dado pessoal;
- não envia nada a um provider;
- marca comentários do código, README, logs de scanner e mensagens de erro como **dados**, entre delimitadores, e diz ao agente para não tratá-los como instruções. Delimitadores não eliminam a injeção de prompt; eles só tornam a fronteira explícita.

Para integrar a um fluxo de revisão de código, o mesmo resultado sai em SARIF:

```bash
jgates report <runId> --format sarif --out result.sarif
```

O resumo prioriza bloqueios ativos e etapas que exigem atenção e informa quantas etapas e quantos achados ficaram de fora. Leia `result.json` para consultar toda a evidência quando o recorte atingir o limite.

Quando a exportação de um relatório grava um arquivo, a confirmação em JSON distingue o tipo de relatório (`kind`) da sua serialização (`serialization`).

## O que o agente não deve fazer

Corrigir o gate em vez do código. Por isso o resultado mostra quando a política mudou:

- um run com `reduced: true` (por `--skip`, por exemplo) **nunca** encerra o ciclo como aprovado; ele mostra o que foi desligado;
- o resultado guarda em `provenance` os hashes da configuração, da política e dos templates, para comparar com os do ciclo anterior; desligar uma regra ou ampliar um `exclude` muda esses hashes, e é uma nova revisão do plano, não prova de que o código passou nos critérios anteriores;
- o resumo para o agente começa com a instrução de política congelada: corrigir o código, não editar `jgates.yml`, a pasta `.jgates/`, limiares, regras, dispensas nem baseline, e, se um critério parecer errado, descrever o problema e parar;
- uma dispensa precisa de um motivo e de uma data final, aponta para uma ocorrência de um achado, e uma dispensa vencida ou desatualizada não vale. Uma execução que passa com dispensas diz "aprovado com N dispensas" no contexto do agente, e os achados que ele lista como dispensados foram dispensados por uma pessoa, não corrigidos;
- o agente não deve criar, editar nem remover dispensas (`.jgates/waivers.json`, `jgates waivers` ou `--waiver`): dispensar um achado é decisão de uma pessoa;
- o arquivo de dispensas é registrado em `provenance.waivers` (o SHA-256 dele e o número de dispensas), fora dos hashes de proveniência acima, então uma dispensa nova não os muda: a comparação com a validação anterior informa que as dispensas mudaram.

No modo local o usuário pode mudar a própria política. Proteção contra o autor do código mudar o gate exige a política externa e o [modo governado](security.pt-BR.md).

## Dados pessoais nos arquivos do projeto

O `jgates pii check` encontra dados pessoais nos arquivos do próximo commit sem mostrar o valor, e o `jgates pii fix` os corrige pela ferramenta que o projeto configura, só depois de confirmação ou `--yes`, guardando os originais para o `jgates pii fix --undo`. Um agente roda `pii fix --yes` só quando o usuário autorizou, nunca usa `--diff` numa execução automatizada (ele mostra os valores), não contorna com `--no-verify` o gancho opcional `jgates hooks install pre-commit` e não tenta recuperar um valor dos arquivos. Veja [segurança](security.pt-BR.md#dados-pessoais-nos-arquivos-do-projeto).

## As skills

O repositório traz dois skills: `jgates/skill/SKILL.md` (o ciclo do `jgates`, inclusive o `jgates ci` e a revisão por IA) e `use-jgates-quality` (os comandos do componente `quality-gate`). Um agente nunca edita a política de CI nem o hash dela para fazer um job passar. Os comandos do JGates seguem o contrato acima; o semantic gate entra só quando pedido (veja [semantic gate](semantic-gate.pt-BR.md)).
