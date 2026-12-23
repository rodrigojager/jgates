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
  com as mesmas palavras. Depois dos achados vêm as evidências de cada fase (por exemplo os registros que uma
  verificação independente decidiu), dentro dos marcadores de dado do texto para o agente: `--detail concise` (o
  padrão) as conta, `--detail detailed` lista cada registro, como a escolha de cópia da tela. `--format json` leva as
  mesmas evidências em `evidence`.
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

### Revisões de contribuidor

Uma revisão de contribuidor avalia uma mudança sua contra a base dela, por exemplo uma correção que você propõe ao
projeto de outra pessoa. Escolha **Contribuidor** em **Forma de avaliar** nas opções da revisão, ou passe
`--assessment contributor`. É uma forma de avaliar, não um método, uma fase nem um rigor: a configuração mantém as suas
etapas e os cartões de fase continuam seis. Ela precisa de um escopo incremental com a sua base
(`--scope incremental --base <ref>`); sem ela a revisão é recusada com `CONTRIBUTOR_NEEDS_BASE`. Nunca é um padrão do
projeto: cada revisão que a quer pede por ela.

- **Configurações.** Um repositório sem configuração de revisão com IA (`extensions.semantic-gate` no `jgates.yml`) é
  revisado com o provedor, o modelo e os limites das suas próprias preferências: **Revisar com IA > Provedores e
  chaves > Revisões como contribuidor**, ou `jgates providers contributor --provider <id> [--model <modelo>]
  [--max-calls <n>] [--timeout-seconds <n>]` (`--clear` as remove). Elas ficam no arquivo de preferências, ao lado das
  preferências de provedores, nunca no projeto. Sem nada definido ali a revisão é recusada com
  `CONTRIBUTOR_NEEDS_PROVIDER`, dizendo onde definir. Um projeto com configuração própria de revisão com IA continua
  usando a dele, e um uso governado mantém a sua política; `jgates ci` nunca lê as suas preferências.
- **Nada é gravado no repositório.** Nenhum `jgates.yml`, nenhuma `.jgates/`, nenhum arquivo de exceção e nenhum
  arquivo de teste; a execução e a sua evidência ficam na sua pasta de dados do JGates.
- **O mesmo resultado que governa.** O veredito, a decisão, o código de saída, as exceções e a política são exatamente
  os de uma revisão comum da mesma mudança. Uma política que exige ou proíbe a forma de avaliar
  (`semantic.options.assessment`) se aplica como a qualquer opção da execução, e uma execução combinada continua presa
  à mesma fonte, ao mesmo escopo e às mesmas configurações.
- **A avaliação da contribuição.** Logo abaixo do veredito, um bloco separado e com título mostra a base e o head da
  mudança, os achados *atribuídos* a ela (introduzidos, agravados ou tornados alcançáveis), os achados *não atribuídos*
  a ela (herdados, movidos ou indeterminados), as preferências como opcionais, e o que esta
  avaliação isolada não executou (os testes e verificações obrigatórias do próprio projeto, as verificações de
  Qualidade quando nenhuma execução de Qualidade foi anexada, o contexto que os limites deixaram de fora). Ela é
  consultiva: nunca aprova nada, e uma parte que ela não avaliou nunca é chamada de aprovada. O relatório do terminal e
  a cópia para o agente trazem o mesmo bloco.
- **O que a mudança fez com cada achado.** Em toda revisão de uma mudança contra a sua base, a fase Veredito mostra a
  atribuição de cada achado, separada da severidade, com o lugar onde ele está ao lado (em uma linha alterada, em um
  arquivo alterado ou renomeado, e o código alterado que o alcança). *Introduzido*: a mudança o causa. *Agravado*: um
  limite existente é ultrapassado ainda mais, com as duas medições e a diferença. *Tornado alcançável*: código alterado
  (um novo chamador, uma proteção removida em outro arquivo) expõe uma falha mais antiga. *Herdado*: falha do mesmo
  jeito na base; um achado grave herdado continua listado à parte, no topo. *Movido*: um arquivo renomeado, uma linha
  intocada. *Indeterminado*: falta a base, um valor medido ou uma afirmação coerente, e o bloco diz o que decidiria.
  *Preferência*: uma sugestão ou um detalhe sem defeito demonstrado. Uma atribuição só é *demonstrada* por
  comportamento: um teste que passa na base e falha no alvo, ou falha nos dois, ou a comparação de Qualidade com a base.
  Todo o resto é *inferido* da afirmação da revisão conferida com esses fatos, e uma afirmação de introduzido para
  código que a mudança nem tocou nem alcança fica registrada como indeterminada. Uma execução de Qualidade anexada é
  lida do mesmo jeito: novo é introduzido, preexistente é herdado, e uma cobertura que cai de 70% para 65% sob um mínimo
  de 80% é agravada em cinco pontos. Um agravamento medido é consultivo: o veredito de Qualidade, a sua comparação com a
  base, as dispensas e o resultado incompleto de uma base obrigatória ausente ficam como estão.
- **O que o repositório espera.** Antes da execução, a prévia mostra um resumo do que o repositório espera da mudança,
  lido na base dela: os arquivos `AGENTS.md` das pastas alteradas até a raiz, `CONTRIBUTING*`, `CODING-STANDARDS*`, as
  configurações de formatador e lint, os scripts de teste e os engines do manifesto do pacote dono, os workflows de CI
  (runners, versões, comandos), os arquivos de versão e compatibilidade, as configurações de bots revisores e os
  modelos de pull request. As regras de um pacote vizinho não são lidas. Cada expectativa mostra o seu tipo (orientação
  dos mantenedores, configuração executável, uma convenção observada que é só consultiva, ou uma inferência
  provisória), o arquivo, a linha e a chave, os arquivos alterados a que se aplica e o que a impõe. Contradições (uma
  versão do Node.js, um gerenciador de pacotes, um script que a orientação cita e nenhum manifesto tem) são listadas,
  nunca resolvidas em silêncio. Quando a mudança edita as próprias regras, as linhas que ela remove e acrescenta são
  mostradas e vale a versão da base: um branch não pode enfraquecer uma regra para si mesmo. Uma instrução que pede
  para mudar permissões, buscar algo, executar um comando para a revisão, revelar um segredo ou reescrever a revisão
  fica de fora e é listada por arquivo, linha e tipo, sem o texto. Nada é executado: uma configuração é descrita a
  partir do texto. Cada arquivo é lido até 64 KiB e 400 linhas, e o resumo até 50 fontes e 256 KiB, com o que ficou de
  fora listado. Sem nenhuma fonte, o resumo diz que nenhuma expectativa pôde ser estabelecida. Cada etapa da revisão
  recebe o resumo como dado citado, um achado pode citar as expectativas em que se apoia, e o resultado as mostra em
  Atlas.

## Regressões geradas

Os métodos podem propor um teste que teria pegado um achado. Essas propostas nunca são aplicadas sozinhas:

```bash
jgates regressions list
```

`jgates regressions show <id>` e `jgates regressions validate <id>` inspecionam e validam uma proposta em um sandbox;
`jgates regressions incorporate <id> --approve` a adiciona às verificações Quality do projeto, e somente com
`--approve`.

`list` mostra o inventário de propostas: quantas propostas as revisões registraram e quantas têm evidência de
execução, agrupadas pelo status atual do achado de cada uma (confirmado, aguarda validação, não resolvido, descartado),
mais as preventivas (um teste de propriedade de um invariante que vale) e as sem vínculo com um achado, com o motivo. Uma
proposta só é ligada ao seu achado pelo achado que o método dela registrou. Um arquivo de propostas que mudou depois que
a revisão o registrou, que não pode ser lido ou que não é um documento de propostas não lista nenhuma proposta e é
informado como tal. O mesmo inventário abre pelo cartão da fase Fit do resultado de uma revisão, onde **Inspecionar a
proposta** carrega o código dela sob demanda.

`jgates regressions copy <id>... [--full]` mostra as propostas selecionadas como texto para colar em um agente de
programação; abaixo do inventário, **Copiar para um agente** faz o mesmo com as propostas marcadas, com uma prévia do
texto e do tamanho dele antes de copiar. A cópia compacta traz, por proposta, a referência, o objetivo, o comportamento
esperado, os rótulos de evidência, o achado e o grupo que a tornam relevante, e os comandos `show` e `validate`, que
precisam do workspace em que a revisão rodou. `--full` (**Completa** na tela) acrescenta o corpo de cada teste e os
pacotes e arquivos do projeto que ele importa, para um agente sem esse workspace. Todo campo vindo do repositório ou de
um modelo é dado citado entre os marcadores de dados, com qualquer marcador dentro dele escapado; segredos e dados
pessoais são mascarados e os caminhos são relativos ao workspace. Um corpo que o mascaramento alterou é informado como
redigido, porque já não é o teste que foi validado. Uma cópia tem no máximo 60.000 bytes: além disso, propostas inteiras
ficam de fora e são listadas com o motivo, nunca cortadas, assim como uma referência que a revisão dela não lista.
Copiar não grava nada no projeto, no perfil nem na revisão.

Cada proposta do inventário tem **Para onde esta proposta vai**, com três destinos. **Manter como evidência da
revisão** é o padrão e não escreve nada: a proposta fica na revisão, onde pode ser inspecionada e validada.
**Adicionar aos testes do próprio projeto** mostra um patch que cria o teste na primeira pasta de testes convencional do
projeto (`test/`, `tests/`, `__tests__/`, ou `tests/` primeiro para pytest), com os imports relativos reescritos para
esse lugar, e o cenário para o agente que corrige; `jgates regressions export-patch <id>` mostra o mesmo patch na saída
padrão (o `git apply` o lê) e os arquivos, o comando do próprio projeto e o cenário na saída de erro. O JGates nunca
escreve um teste nativo, e um teste nativo aplicado fora do JGates conta como exportado até a execução do próprio
projeto verificá-lo. Um cenário não tem teste: este destino entrega o texto dele para o agente. **Torná-la uma regressão
do Quality** mostra os arquivos exatos que uma adoção no Quality escreve (o teste, o manifesto, o executor, o schema de
evidência, o template e a entrada do `jgates.yml`, esta escrita por último; um `jgates.yml` sem lista de templates
recebe uma que nomeia os templates embutidos que ele já tinha antes da nova entrada, para que a adoção não desligue
nenhuma outra verificação), cada um com o hash antes e depois, o diff
com valores sensíveis mascarados, a última validação e os avisos a aceitar; `jgates regressions incorporate <id>
--preview` mostra o mesmo. O Quality só aceita um teste que alguma tentativa executou até um veredito; um que ainda falha
no alvo revisado traz o aviso de que a verificação falha até o defeito ser corrigido. Um manifesto que existe e não pode
ser interpretado recusa a visualização com `MANIFEST_DAMAGED`; ele nunca é lido como vazio. Uma visualização não escreve
nada.

Cada proposta registra o pacote de que trata e o que esse pacote permite, mostrado em **O que o JGates pode fazer com
ela**: a raiz do pacote (a pasta mais próxima com um manifesto), o framework de testes que os próprios testes, o
manifesto e o script de teste dele estabelecem (um script é descrito, nunca executado), a base de importação e quatro
capacidades, cada uma com o motivo quando está indisponível. **Cenário para um agente** está sempre disponível.
**Código de teste nativo** está disponível para node:test e pytest, e para Vitest e Jest só quando o pacote já tem um
teste desse framework para seguir: o teste nativo então usa a pasta, o sufixo de arquivo e os imports desse teste,
mantém as asserções e é marcado como nunca executado pelo JGates. **Validação isolada** e **Regressão do Quality**
existem só para node:test e pytest; um teste Vitest ou Jest não é validado nem adotado no Quality, mesmo que o Quality
execute a suíte desse framework. fast-check e Hypothesis são usados só onde o pacote já os usa. Go, xUnit, NUnit,
FsCheck, cargo test, proptest, JUnit e jqwik são reconhecidos e recebem um **cenário portátil** (estado inicial,
entradas, passos, o que observar, o resultado esperado e o proibido, controles, como desfazer, caminhos, pré-requisitos e
por que não é um teste), assim como um pacote cujas fontes discordam sobre o framework ou que não dá evidência. Um
cenário nunca conta como teste executado e nunca confirma um achado. Uma regra do repositório contra novos testes (um
guia de contribuição, uma instrução para agentes, um resumo do Contributor) desliga o destino nativo e o motivo continua
visível; um destino indisponível é oferecido com o motivo no lugar da ação.

**Adotar no Quality**, abaixo de uma visualização do Quality (depois de você marcar que aceita os avisos dela, quando
houver), adota exatamente o conjunto de mudanças mostrado; `jgates regressions incorporate <id> --approve --token
<token>` faz o mesmo com o token que a visualização mostrou (sem `--token`, adota o conjunto calculado naquele momento).
A adoção primeiro executa o teste de novo em um contêiner sobre a árvore de trabalho atual, e ele precisa chegar ao
veredito que a visualização mostrou. Depois, sob uma trava do workspace, escreve cada arquivo em um arquivo temporário ao
lado do destino, registra-os em `.jgates/regressions/.adoption-journal.json` e os renomeia: o teste, o executor, o
schema e o manifesto primeiro, o template e o `jgates.yml` por último, para que o Quality só execute a verificação quando
tudo o que ela lê existir. Se uma escrita falha, os arquivos já escritos voltam a ser como eram; se o processo para, a
próxima adoção ou visualização desfaz a interrompida e avisa (`ADOPTION_RECOVERED`). Um arquivo do projeto alterado
depois da visualização recusa a adoção com `ADOPTION_STALE` e nada é escrito, então nenhuma edição se perde; um destino
que é um link é recusado; uma aprovação repetida responde `ALREADY_INCORPORATED`; sob uma política governada a adoção é
recusada como qualquer escrita da configuração do projeto. Nada é preparado para commit nem commitado: você revisa as
mudanças e as versiona com o seu código. Uma proposta adotada mostra **Adotado no Quality** com um link para a última
execução do Quality que executou a verificação, e o cartão dessa verificação em um resultado do Quality leva de volta à
revisão e à proposta enquanto essa revisão estiver na pasta de dados (um clone novo mostra a verificação sem link). A
verificação aparece na categoria de testes que já existe, como qualquer verificação unitária.

Cada execução de um teste proposto (uma validação, ou a execução de um reprodutor pelo próprio método) é registrada
como uma tentativa em `evidence/regressions/observations.jsonl` da revisão, e cada proposta mostra rótulos de evidência
derivados dessas tentativas: **Gerado**, **Executável** (o caso que ela declara rodou até passar ou falhar), **Passou
em uma versão**, **Reproduzido** (esse caso falhou com a mensagem declarada em uma versão dita com o defeito),
**Regressão comprovada**, **Inválido** (erro de sintaxe ou de importação do próprio teste) e **Inconclusivo** (nada
coletado, um pacote faltando, tempo esgotado, árvore ausente, um caso que o relatório do executor não cita, outra versão
do teste, ou execuções que discordam). Só **Regressão comprovada** significa um defeito corrigido: o caso declarado
falhou com a mensagem declarada em uma versão dita com o defeito e passou em uma versão dita sem ele, com a mesma imagem
e as mesmas dependências, com um caso de controle declarado passando nas duas. Se uma versão tem o defeito é dito por
quem pede a execução, nunca deduzido de qual versão é mais antiga, e o que um teste imprime nunca é evidência. Um teste
que não declara a mensagem de falha ou um caso de controle nunca pode ser comprovado.

Quando a validação de testes da revisão está em **Gerar e validar** ou **Gerar e comparar**, as propostas que ela
seleciona rodam no fim da revisão, depois das fases e antes de o resultado ser gravado. Cada uma roda em um contêiner da
imagem de ferramentas (nativamente dentro dela quando o próprio JGates roda lá, o que a tentativa registra) sobre uma
cópia da árvore que a revisão julgou: o commit dela com os arquivos não commitados que ela leu, nunca arquivos que
mudaram depois. Se um desses arquivos mudou, a tentativa é pulada com `VALIDATION_TREE_CHANGED` e nada roda em outra
árvore. Em **Gerar e comparar** o mesmo teste roda também na base de comparação da revisão; sem ela, a segunda tentativa
diz que a comparação não foi possível. Um teste de um achado confirmado é declarado como rodando em uma versão com o
defeito; nenhuma outra declaração é feita. Um único prazo cobre preparar a cópia, o teste e a remoção dela: o que resta
do tempo da revisão, limitado pelos orçamentos de execução, cujos limites de memória e de processos também valem para o
contêiner. Todo resultado, uma falha, um tempo esgotado, um cancelamento ou um pulo, é uma tentativa: não chama nenhum
modelo e nunca muda as fases nem o veredito da revisão. A tela da execução mostra essas tentativas em um bloco
**Validação dos testes** abaixo das fases. `jgates regressions validate <id> [--against <revisão>]` e o
`POST /api/semantic/proposals/<run>/<id>/validate` do servidor fazem o mesmo para uma proposta sob demanda: o alvo revisado e, com `--against`, também essa revisão, para
comparar os dois resultados.

`jgates regressions check-patch <id> --before <revisão> [--after <revisão>]` e
`POST /api/semantic/proposals/<run>/<id>/check-patch` verificam uma correção sem chamar modelo: o teste da proposta roda
do mesmo modo na revisão anterior à correção, declarada como portadora do defeito, e na revisão depois dela (a árvore de
trabalho como está quando `--after` é omitido), declarada sem ele. As revisões são copiadas para uma pasta descartável
da revisão; a árvore de trabalho, a proposta e o veredito da revisão nunca mudam. O resultado separa o que rodou em cada
ponta do que isso mostra: a falha original (**corrigida** só quando a asserção declarada reproduziu a falha declarada
antes e passou depois), os casos válidos e cada caso de estresse declarado (interrupção, nova tentativa, conclusão
atrasada, chamada concorrente) depois da correção. Uma correção **fecha** o defeito só quando a falha original está
corrigida, ao menos um caso válido rodou nas duas pontas e todo caso válido se mantém, e nenhum caso de estresse que rodou
quebrou. Um caso válido ou de estresse que não rodou fica como pergunta em aberto, com o motivo, o impacto e a próxima
prova. Uma árvore ausente, uma execução interrompida ou duas execuções com executores, imagens ou dependências diferentes
deixam a falha original desconhecida, com o motivo. O comando sai com 0 só quando a correção fecha. A seção
**Verificações de correção**, aberta pela fase Verdict, mostra a verificação mais recente de cada proposta; só uma
correção que fecha aparece como **Correção verificada**.

Cada achado de uma revisão também lista sua base de evidência, aberta pelo cartão da fase Verdict, no cartão do achado e
como uma linha por achado no relatório do terminal, na exportação em Markdown e na cópia para um agente. Um achado pode
ter várias: **Suspeita** (só o contexto que o relatou diz isso; esse achado também traz **Não comprovado**),
**Rastreado no código** (um contexto nomeado o validou e citou o que leu), **Confirmado de forma independente** (um
contexto novo verificou o registro confirmado), **Reproduzido em execução** (uma tentativa reproduziu a asserção
declarada, ou uma revisão de reprodução o confirmou), **Regressão comprovada**, **Verificado de forma determinística**
(uma verificação de patch com evidência comportamental, cobrindo só o que o teste exercitou) e **Investigação
inconclusiva** (uma verificação o contestou ou rebaixou, ou uma reprodução tentou e não reproduziu). Cada base nomeia o
que a apoia: a etapa e o contexto, a tentativa, a proposta ou a verificação. Um contexto que repete uma afirmação, ou uma
segunda tentativa que diz o mesmo, não acrescenta nada. Um registro confirmado da auditoria de segurança é rastreado no
código e confirmado de forma independente, nunca reproduzido. A base nunca muda a severidade de um achado, seu status
registrado nem o veredito.

Cada achado também tem um **resumo de reparo**, na fase Folio, no cartão do achado e na cópia para um agente. O resumo
conciso traz o ID estável do achado, o impacto, o método e o local, a garantia que ele quebra, quando falha, o
comportamento esperado e o observado (ou inferido), o nível de evidência e a próxima verificação. A cópia detalhada
acrescenta as referências de evidência, a causa provável e se a revisão a afirmou ou ela é incerta, variantes próximas,
testes vinculados, o comportamento que uma correção precisa preservar, os controles negativos, a recuperação e os
critérios de aceitação. O resumo só junta o que a revisão registrou (o candidato, a garantia do plano que ele nomeia, os
controles da contestação, as propostas vinculadas e a base de evidência): um campo sem registro aparece como
**desconhecido**, então um método que não registra garantia, controles nem causa nunca mostra um. O texto dele é dado
dentro dos marcadores de dados da cópia, separado das quatro regras da cópia.

Ocorrências que podem ter a mesma causa raiz aparecem como **grupos de causa**, na fase Verdict, com o número de grupos
e o de ocorrências lado a lado. Os grupos são calculados a cada pedido a partir dos registros das revisões, entre os
métodos de uma fila: duas ocorrências se juntam quando nomeiam a mesma chave de causa raiz, ou a mesma classe de fraqueza
em linhas próximas. Cada grupo mostra uma explicação comum, os sinais que o ligam, onde seus membros divergem (status,
severidade, classe ou dispensa) e cada membro com seu próprio método, ID original, severidade, status, dispensa, base de
evidência, critérios de aceitação e um link para a revisão original. Um grupo ligado só por palavras-chave ou por linhas
próximas aparece como **Associação possível**. **Mostrar fora deste grupo** separa um membro que não pertence a ele, e
**Desfazer** o traz de volta; a escolha fica guardada só para aquela revisão, na pasta de dados
(`workspaces/<id>/semantic-preferences/groups/`), nunca no checkout, e uma execução e a fila que começa com ela guardam
escolhas separadas. Uma separação deixa de valer, com um aviso, quando um membro que ela nomeia não está mais na revisão;
uma escolha guardada que não pode ser lida é ignorada e os grupos calculados são mostrados. As ocorrências fora de grupos
continuam listadas. Um grupo nunca muda um registro de execução, uma dispensa, uma severidade nem o veredito, e um reparo
encerra só as ocorrências verificadas por si mesmas. A cópia detalhada para um agente lista cada grupo com os critérios
de aceitação de cada membro. `GET` e `PUT /api/semantic/reports/<run|selection>/<id>/groups` servem os mesmos grupos; um
`PUT` leva a revisão que leu e é recusado quando uma escolha mais nova foi guardada depois.

## A área de revisão por IA e seus mascotes

O `jgates ui` mantém a revisão por IA em uma área própria, **Revisar com IA** no menu (Nova revisão, Histórico,
Instruções, Provedores e chaves). Uma nova revisão passa pelas etapas Quem revisa, O que revisar, Métodos, Prévia, Execução e
Relatório. A área tem seis mascotes de IA, um por fase: reconhecimento, caça guiada pela cobertura, validação dos candidatos, saída estruturada,
verificação independente e relatório; como os do Quality, cada um tem como título o que faz e mostra o seu status embaixo. Os seis mascotes do Quality nunca mostram trabalho de IA e
os mascotes de IA nunca mostram um domínio do Quality. Veja [os mascotes Semantic](semantic-mascots.pt-BR.md).
