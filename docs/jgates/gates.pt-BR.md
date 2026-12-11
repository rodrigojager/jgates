# JGates: os dois gates e a sequência

O JGates V2 tem dois gates que você escolhe de forma independente. O **Quality** é determinístico e não gasta tokens:
os adaptadores, mascotes e resultados que você já conhece. O **Semantic** é raciocínio e investigação por modelo, com
execuções, histórico, telas e mascotes próprios. Escolher os dois cria duas execuções distintas, nunca uma execução com
dois veredictos.

## Escolhendo os gates

O padrão é só o Quality. A escolha fica em `selection.gates` do `jgates.yml` (ou de um perfil) e pode ser trocada em uma
execução:

```bash
jgates run --gates quality --dry-run
jgates run --gates quality,semantic --dry-run
jgates run --gates semantic --dry-run
```

`--dry-run` mostra o plano da sequência sem executar nada: quais gates rodam, de onde veio cada escolha e, para o
Semantic depois do Quality, se o pré-requisito do Quality seria atendido. A interface mostra o mesmo plano em uma nova
validação (os gates são escolhidos em **O que validar**, e **Plano** mostra o plano dos dois) e na visão geral da sequência.

## Identidade das execuções e sequências

- Execuções Quality são `run_...`, execuções Semantic são `sem_...` e uma sequência é `seq_...`. Um ID de execução nunca
  serve aos dois gates.
- Uma sequência é um pequeno registro de coordenação que liga as referências das execuções em ordem. Ela nunca reescreve
  a decisão de nenhuma das execuções.
- O Semantic nunca sobrescreve um resultado do Quality, e uma execução Quality nunca chama um modelo.
- Semantic sozinho funciona sem nenhum histórico do Quality.

## Quando o Semantic começa depois do Quality

O Semantic começa automaticamente só depois de uma aprovação do Quality completa, atual e não reduzida. Caso contrário a
sequência para com um código de motivo e a execução Semantic não é criada: `QUALITY_FAILED`, `QUALITY_INCOMPLETE`,
`QUALITY_REDUCED`, `QUALITY_INVALID`, `QUALITY_CANCELLED`, `QUALITY_ERROR`, `QUALITY_TIMEOUT`, `QUALITY_PARTIAL`,
`SOURCE_CHANGED`, `SOURCE_UNVERIFIABLE`, `QUALITY_SCOPE_*`, `SEMANTIC_SETTINGS_CHANGED`, `QUALITY_REVISION_MISMATCH` (a execução do Quality analisou outra revisão ou outro estado de alterações locais que o alvo da revisão por IA) e `QUALITY_COVERAGE_MISSING`.

```bash
jgates run --gates quality,semantic --manual-advance
jgates run --advance <sequence-id>
jgates run --gates quality,semantic --reuse-quality
```

- `--manual-advance` roda o Quality e espera: a sequência fica aberta até você avançar com `--advance` (ou pela
  interface).
- `--reuse-quality` reaproveita uma execução Quality anterior em vez de rodar o Quality de novo, só quando ela ainda é
  atual para a mesma fonte e escopo; a sequência registra essa procedência.
- `--advance` continua uma sequência em espera quando o pré-requisito é atendido.

Cancelar uma sequência solicita a parada da fase ativa e preserva a decisão de cada execução concluída. A sequência pode efetivar um cancelamento salvo após a saída do processo que a executava, inclusive no Windows. O cancelamento durante uma sequência na CLI retorna o código 130.

## Escopo, comparações e repetição do Quality

A CLI e a interface usam o alvo salvo no projeto: `selection.scope`, `selection.paths` e `selection.base` do `jgates.yml`. `jgates run` sem `--scope` também os segue. As opções explícitas da CLI têm precedência. Um plano combinado mostra o alvo resolvido para os dois gates e o provedor e modelo exatos da revisão por IA. O pré-requisito do Quality cobre todos os assuntos selecionados pela revisão e vincula o estado do código-fonte, as revisões comparadas e as configurações revisadas. Se esses dados mudarem, é preciso um novo plano ou aprovação. Um template obrigatório sem componente, uma ferramenta obrigatória indisponível ou uma verificação obrigatória de arquitetura indisponível bloqueia o início na CLI, na API e na interface. Verificações explicitamente opcionais continuam opcionais.

Em um escopo de mudanças, o JGates compara os resultados com a base quando uma ferramenta precisa do projeto inteiro. Achados novos podem bloquear mesmo em arquivos que a mudança não tocou. O resultado lista separadamente os achados que já existiam, e o JGates reutiliza um resultado comparável da base para o mesmo commit e plano. Quando a base não pode ser verificada, o resultado fica incompleto. O escopo completo continua avaliando o projeto inteiro.

Um commit inicial é comparado com a árvore vazia. Um clone raso sem o pai disponível informa a falta da base. As execuções por revisão leem a configuração do commit fixado e respeitam seus atributos de fim de linha. Entradas ilegíveis, erros ao listar arquivos e objetos Git LFS sem conteúdo no escopo deixam a atribuição incompleta. Resultado e Histórico informam as alterações da árvore de trabalho e os arquivos locais incluídos.

O Histórico repete a solicitação salva com sua seleção, escopo e opções. Copiar para o agente usa as revisões Git analisadas quando disponíveis. Execuções antigas indicam campos ausentes. Um comando que usa a árvore de trabalho depende dos arquivos atuais.

Planos exportados usam hashes SHA-256 canônicos para configurações e artefatos. A repetição confere esses hashes e reconhece caminhos equivalentes do workspace no Windows. Se ainda for preciso preparar o motor, o plano repetido preserva a ação de recuperação. Use `jgates config validate --revision <ref>` para verificar a configuração de um commit Git. A consulta à configuração informa a origem de um valor herdado de uma configuração mais abrangente.

## Comando Quality independente

O comando independente `quality-gate` aceita intervalos explícitos do Git e seleção de caminhos. Use `--scope-only` para ver os caminhos selecionados e omitidos sem executar ferramentas. Os intervalos usam o conteúdo das revisões fixadas no Git. O escopo distingue seleções ausentes, vazias, totalmente excluídas e sem alterações. As exclusões usam padrões do tipo gitignore, e inclusões explícitas podem restaurar caminhos excluídos. Os caminhos preservam espaços e acentos. As projeções temporárias são removidas após sucesso, falha ou cancelamento, salvo quando você solicita a retenção com `--keep-scope` (ou `QUALITY_GATE_KEEP_SCOPE=1`).

O inicializador PowerShell `quality-gate.ps1` delega ao inicializador Node (o Node é obrigatório), encaminha os argumentos, preserva seu código de saída e usa a mesma alternativa local. Seu escopo padrão é `changed`, como no inicializador Node; antes ele forçava `full`, e `--scope full` mantém esse comportamento. `--no-pull` faz o Docker executar a imagem escolhida com `--pull=never`. A imagem precisa estar disponível localmente, ou a compilação fornecida pelo pacote precisa estar habilitada e disponível.

## Execuções Semantic

```bash
jgates semantic methods
jgates semantic plan --method general-review --rigor standard
jgates semantic run --scope selected --path <path> --method security-audit --rigor deep
jgates semantic status <run_id>
jgates semantic history
jgates semantic cancel <run_id>
jgates semantic report <run_id>
jgates semantic prompts
```

- `plan` mostra o que rodaria (escopo, método, orçamento, bloqueios) e não gasta nada. `run` executa.
- `status`, `history` e `cancel` atuam só em execuções Semantic. Cancelar para apenas os processos que a execução
  iniciou e mantém a evidência parcial.
- `report` imprime o relatório final de uma execução, ou da fila inteira quando a execução é um de vários métodos
  iniciados juntos (`--single` limita a essa execução): o veredito, todos os achados com o mesmo problema encontrado
  por mais de um método mostrado uma vez, e as revisões que não concluíram com o motivo. `--format markdown` ou
  `--format json` entrega como documento, e `--agent-context` entrega o texto seguro para um agente de código
  (corrigir o código, nunca os critérios; achados marcados como dado). É o que a tela da fila mostra quando termina,
  com as mesmas palavras.
- `prompts` lista o que cada método diz ao modelo (o objetivo, os critérios e as instruções de cada etapa), quais
  partes o projeto personalizou em `.jgates/ai-review/` e o arquivo que decide cada uma; `--method <id>` limita a
  alguns métodos e `--export <dir>` grava o texto padrão de cada parte, para copiar e editar. Não chama nenhum modelo.
  Veja [personalizar o que a IA verifica](semantic-methods.pt-BR.md#personalizar-o-que-a-ia-verifica).
- Use `--events-jsonl <file>` para receber eventos em linhas JSON, `--run-id` para escolher uma execução e
  `--quality <run_id|latest>` para anexar uma execução Quality como evidência.

### Escopo

O escopo diz quais arquivos são o assunto da revisão. Ele é independente do rigor e do orçamento, e nunca é ampliado em
silêncio.

| Modo | Flags | Significado |
| --- | --- | --- |
| `full` | `--scope full` | A revisão recomendada do projeto inteiro. |
| `selected` | `--scope selected --path <p> --subsystem <s> --exclude <p>` | Só os caminhos ou subsistemas que você nomear. |
| `incremental` | `--scope incremental --base <ref> --target <ref> --dirty none` | O que mudou entre duas referências, com ou sem alterações não commitadas. |

Para pré-visualizar a revisão do projeto inteiro, use `jgates semantic plan --scope full`. Para pré-visualizar uma revisão incremental com todas as mudanças sem commit e cobertura herdada, use `jgates semantic plan --scope incremental --base <ref> --target <ref> --dirty all --baseline latest`.

No escopo incremental a revisão geral recebe também as linhas que cada arquivo ganhou e perdeu em relação à base, e revisa a mudança e o que ela afeta (veja [Revisão geral](semantic-methods.pt-BR.md#revisão-geral)). A revisão diferencial é o método que compara o antes e o depois a fundo.

Use `--dirty all` para incluir todas as alterações não commitadas ou repita `--dirty <path>` para selecionar alterações. `--dirty none` é o padrão. Use `--baseline latest` ou `--baseline <sem_id>` para herdar a cobertura de uma execução limpa anterior elegível. Sem uma linha de base, a cobertura herdada aparece como `NO_BASELINE`. A conclusão do escopo é informada separadamente da
cobertura do repositório.

### Contexto, métodos, rigor e orçamento

- Contexto: `--context-policy`, `--context-max-files`, `--context-max-depth`, `--context-max-bytes` e
  `--allow-context <path>` controlam até onde a revisão pode ler além dos assuntos. Toda recusa e expansão é registrada.
- Os métodos são a única escolha do que roda: `--method <id>[,<id>]` (veja [os métodos Semantic](semantic-methods.pt-BR.md)).
  A etapa **Métodos** de uma nova revisão os oferece como caixas de seleção, com Revisão geral marcada por padrão e ao menos um obrigatório; cada
  método escolhido roda como sua própria revisão, em ordem. `--purpose general-review|security` é apenas um atalho que
  seleciona os métodos desse propósito (`--purpose security` equivale a `--method security-audit`); com os dois, os
  métodos vencem.
- `--rigor quick|standard|deep` define quanto do orçamento é reservado à validação antes da caça.
- `--budget-calls` e `--budget-tokens` limitam chamadas e tokens. Um orçamento esgotado antes da validação necessária
  deixa a execução incompleta, nunca favorável.

Saída de modelo ausente, malformada ou inacabada é inválida ou incompleta, nunca uma aprovação. Severidade, estado de
confirmação (`confirmed`, `needs-validation`, `rejected`), completude da execução e cobertura são campos separados.

## Regressões geradas

Os métodos podem propor um teste que teria pegado um achado. Essas propostas nunca são aplicadas sozinhas:

```bash
jgates regressions list
```

`jgates regressions show <id>` e `jgates regressions validate <id>` inspecionam e validam uma proposta em um sandbox;
`jgates regressions incorporate <id> --approve` a adiciona às verificações Quality do projeto, e somente com
`--approve`.

## A área de revisão por IA e seus mascotes

O `jgates ui` mantém a revisão por IA em uma área própria, **Revisar com IA** no menu (Nova revisão, Histórico,
Provedores e chaves). Uma nova revisão passa pelas etapas Quem revisa, O que revisar, Métodos, Prévia, Execução e
Relatório. A área tem seis mascotes de IA, um por fase: reconhecimento, caça guiada pela cobertura, validação dos candidatos, saída estruturada,
verificação independente e relatório; como os do Quality, cada um tem como título o que faz e mostra o seu status embaixo. Os seis mascotes do Quality nunca mostram trabalho de IA e
os mascotes de IA nunca mostram um domínio do Quality. Veja [os mascotes Semantic](semantic-mascots.pt-BR.md).
