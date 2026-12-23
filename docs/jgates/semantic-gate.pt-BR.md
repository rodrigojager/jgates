# JGates: o semantic gate

O semantic gate é a revisão por IA do JGates: um modelo de IA examina o código (correção, testes, segurança, manutenção, arquitetura, desempenho), lendo ele mesmo os arquivos com ferramentas só de leitura, em etapas que o JGates controla. Cada revisão é uma execução própria, com seus achados e sua conclusão, e nunca muda a decisão de uma validação.

## Quando ele roda

Uma revisão só roda quando você a inicia: em **Revisar com IA > Nova revisão** ou com `jgates semantic run`. Veja [os dois gates](gates.pt-BR.md) e [os métodos de revisão por IA](semantic-methods.pt-BR.md) para consultar escopos, filas e relatórios. Uma validação (`jgates run`) nunca chama um modelo.

Uma revisão também precisa de um provedor: escolha um pela interface (abaixo) ou em `extensions.semantic-gate` no `jgates.yml`. O `jgates init` não configura provedor.

```yaml
extensions:
  semantic-gate:
    provider: openai
    model: um-modelo
    apiKeyEnv: MINHA_CHAVE_DE_API
    timeoutSeconds: 120
```

```bash
jgates semantic run
```

O bloco aceita estas chaves:

| Chave | O que define |
| --- | --- |
| `provider` | Um provider da tabela abaixo, ou o nome de uma [conexão](#preferências-e-conexões) das suas preferências. |
| `model`, `reasoningEffort`, `variant` | O modelo e, onde o provider aceita, o esforço de raciocínio ou (OpenCode) a variante dele. |
| `baseUrl`, `allowInsecureHttp`, `apiKeyEnv` | O endereço e o nome da variável da chave, quando não são os do próprio provider. A `baseUrl` do projeto segue a mesma regra das preferências (`http` só para loopback; `allowInsecureHttp: true` confirma outro host). |
| `excludes`, `include`, `masking` | O que uma revisão pode ler e o que é mascarado antes de chegar ao provider (veja [o que o provider recebe](#o-que-o-provider-recebe)). |
| `timeoutSeconds` | O limite de cada chamada ao provider (120 por padrão). |
| `maxCalls` | O limite de chamadas registrado para uma revisão que não define orçamento próprio (4 por padrão). O que uma revisão pode gastar vem do rigor, ou do orçamento escolhido ao iniciá-la (`--budget-calls`, `--budget-tokens`). |
| `command` | O executável de um agente de linha de comando, quando não é o nome do comando do próprio agente no `PATH`. |
| `costPerCall` | Quanto uma chamada custa para você; com ele, o resultado traz o custo total (chamadas vezes o valor). |
| `enabled` | `false` desliga a revisão por IA sem apagar o resto. |
| `defaults` | O padrão do projeto para cada [opção da revisão](#opções-da-revisão). |

Uma chave desconhecida é um problema do bloco (estado `invalid`), e nenhuma revisão começa enquanto ele não for corrigido.

## Escolher o provedor pela interface

No `jgates ui`, a área **Revisar com IA** guia a escolha. Em **Nova revisão**, a primeira etapa, **Quem revisa**, pergunta "Quem vai fazer a revisão por IA?": escolha um agente que já está no seu computador ou uma API com chave. A escolha vale para este projeto e fica no `jgates.yml` dele (`extensions.semantic-gate.provider`); ela vale mais que os seus padrões de usuário (abaixo). No modo governado, em que uma política fixa a configuração, a etapa só mostra.

- **Agentes de linha de comando.** A tela lista os CLIs de agente que ela suporta (`claude-code`, `codex-cli`, `opencode` e `antigravity-cli`) e confere cada um neste computador: se está instalado (e a versão), se tem login e quais modelos oferece. O estado aparece como **Pronto**, **Falta entrar**, **Login não confirmado** (o comando de status do CLI não deu uma resposta clara; se você já entrou, pode usar), **Não instalado** (com o comando de instalação, para rodar num terminal e depois **Verificar de novo**) ou **Verificando…**. Nenhum precisa de chave: usam o login que você já fez no próprio CLI.
- **Entrar.** O botão **Entrar** abre um terminal com o comando de login do próprio CLI e espera; quando você termina lá e volta para a janela, o JGates confere de novo sozinho. No seu terminal, rode o comando do provedor: `claude auth login`, `codex login`, `opencode auth login` ou `agy login` e siga as instruções para entrar. O JGates não tem OAuth próprio: nunca lê, copia nem guarda os tokens do CLI, só pergunta ao CLI se há login. Uma revisão (ou uma fila de vários métodos) cujo provedor é um CLI que não está instalado, ou que está sem login do jeito que o JGates o executa, não começa: a prévia, o `jgates semantic plan` e o `jgates semantic run` mostram o bloqueio com o comando de login exato (quando o CLI não dá uma resposta clara em poucos segundos, a revisão começa e confere de novo por conta própria).
- **O Codex tem um login próprio para o JGates.** O JGates inicia o Codex com uma pasta do Codex só dele (`CODEX_HOME` apontando para `agent-cli/codex` na [pasta de dados](data-folder.pt-BR.md) do JGates), e não com o seu `~/.codex`: o Codex não tem opção para ignorar as instruções da pasta dele (`AGENTS.md`), e uma revisão não pode seguir as suas regras pessoais de agente. O JGates cria a pasta e o `config.toml` dela (que também deixa de fora o `AGENTS.md` do projeto revisado e, no Windows, liga o sandbox do Codex no modo que não exige administrador: sem sandbox o Codex pede a aprovação de uma pessoa antes de cada comando, e uma revisão não tem a quem pedir, então não leria nenhum arquivo); você faz login nela uma vez, com **Entrar** ou no seu terminal com `$env:CODEX_HOME = '<pasta de dados>\agent-cli\codex'; codex login` (PowerShell) ou `CODEX_HOME='<pasta de dados>/agent-cli/codex' codex login`. A interface mostra o comando exato. O seu Codex e o login dele continuam como estão; o modelo que você definiu no seu `~/.codex/config.toml` continua sendo oferecido primeiro. O `jgates uninstall` remove essa pasta junto com o resto da pasta de dados.
- **O Antigravity roda como o CLI do próprio Google, com o seu login.** O JGates inicia o `agy` oficial, somente leitura, com uma pasta pessoal só dele, e deixa o `AGENTS.md`, o `GEMINI.md` e a pasta `.agents/` da raiz do projeto fora do que ele lê. Veja [Antigravity CLI](#antigravity-cli) abaixo.
- **O OpenCode roda com o seu login, sem a sua configuração.** O JGates inicia o OpenCode somente leitura, com uma pasta de configuração só dele e sem a configuração do projeto, então uma revisão segue apenas o que o JGates entrega a ela. Veja [OpenCode](#opencode) abaixo.
- **APIs com chave.** Provedores que cobram por uso na sua conta. O estado diz **Falta a chave** ou **Falta configurar** (por exemplo, uma URL base) e leva a **Provedores e chaves**, onde a chave é guardada.
- **Modelo.** O seletor de modelo é alimentado pelos modelos que o próprio CLI informa (ou pela lista do provedor, no caso de uma API); também dá para digitar um.
- **Esforço de raciocínio.** O Codex CLI, a API da Anthropic e o OpenRouter informam os níveis aceitos por modelo. O Claude Code informa os níveis que o CLI instalado aceita, com disponibilidade conforme o modelo e a conta. OpenAI e gateways compatíveis com a OpenAI também aceitam um esforço explícito nos modelos que oferecem esse recurso. Se a API não listar os níveis exatos, informe um valor aceito pelo modelo ou mantenha o padrão do provedor. O Antigravity CLI traz o esforço no próprio nome do modelo, então não tem ajuste de esforço.
- **Variação do modelo.** No OpenCode, escolha entre as variações que o catálogo informa para o modelo selecionado, inclusive as de provedores configurados. Uma variação pode combinar esforço de raciocínio e outras opções. Mantenha o padrão do provedor para deixar a escolha com o OpenCode.

As escolhas explícitas ficam em `extensions.semantic-gate`, como `reasoningEffort` ou `variant`, e se aplicam à revisão por IA do projeto. Ao trocar de provedor ou de modelo, os dois campos voltam ao padrão. A consulta usa catálogos e a ajuda dos CLIs, sem enviar um prompt de revisão.

A mesma lista existe no terminal: o `jgates providers list` mostra os providers de CLI com o estado de instalação e de login ao lado dos providers de API e das conexões. Uma ferramenta ou um CLI que você instala com a interface aberta é encontrado quando você confere de novo (o servidor relê o `PATH` antes).

### Antigravity CLI

O `antigravity-cli` é o Antigravity CLI do Google (`agy`). Cada etapa de uma revisão inicia o `agy` sem modificação, como um processo separado e sem a interface dele, e o próprio agente faz a revisão, lendo os arquivos com a ferramenta dele.

- **Por que esse uso é permitido.** Os [termos do Antigravity](https://antigravity.google/terms) (seção 6) e o [FAQ do Antigravity](https://antigravity.google/docs/faq), do Google, permitem rodar o CLI sem modificação pelas interfaces que ele oferece, inclusive "calling it as a tool or subagent from another harness" (chamá-lo como ferramenta ou subagente de outro programa) e "using the Antigravity CLI in headless mode" (usar o Antigravity CLI sem interface). Eles proíbem usar as credenciais dele (como tokens OAuth) fora do programa oficial, modificar ou contornar esse programa, usá-lo como um simples repassador de modelo para o laço de outro agente e dividir o plano de uma pessoa entre várias. O JGates fica dentro disso: roda o `agy` oficial com o login que você fez no próprio `agy`, nunca lê nem copia um token, e deixa o `agy` fazer a revisão com as ferramentas dele, em vez de tirar dele as respostas do modelo. Use com a sua própria conta, no seu próprio computador.
- **Login.** Rode `agy login` num terminal, ou use **Entrar**, que abre esse terminal. O `agy` guarda o login no cofre de credenciais do sistema operacional. O JGates pergunta com `agy login --status` e guarda só o estado e a forma de login, nunca a conta.
- **Somente leitura, pelas permissões do próprio CLI.** O `agy` não tem modo somente leitura, e no Windows 10 não tem sandbox. Cada sessão de revisão recebe regras de permissão que valem só para ela (`--settings`, nunca salvas): ler é permitido dentro da pasta da revisão; gravar arquivos, rodar comandos de shell, acessar URLs e usar ferramentas MCP é negado; e o modo padrão fica fixado, então nada é aprovado automaticamente. Sem ninguém para aprovar, todo o resto é recusado. O `agy` encerra a sessão numa chamada de ferramenta recusada, então a revisão para com um erro que diz qual foi a chamada e onde está o log daquela sessão; o que o agente já tinha escrito nunca é lido como resposta.
- **A sua configuração de agente não é carregada.** O `agy` não tem opção para ignorar as regras, skills, hooks, plugins e servidores MCP que ele carrega da pasta pessoal (`~/.gemini`, `~/.agents`). Por isso o JGates inicia todo processo do `agy` (uma revisão, o estado do login, a lista de modelos) com uma pasta pessoal só dele: `USERPROFILE` e `HOME` apontam para `agent-cli/antigravity-home` na [pasta de dados](data-folder.pt-BR.md) do JGates. O seu login continua valendo, porque fica no cofre de credenciais e não nessa pasta. Isso foi verificado no Windows. No macOS e no Linux o JGates faz o mesmo, mas não foi testado lá: se o `agy` não encontrar o seu login a partir dessa pasta, o cartão mostra **Falta entrar**.
- **Os arquivos de instruções do projeto ficam de fora.** O `agy` sempre segue o `AGENTS.md` e o `GEMINI.md` da pasta em que começa e tudo o que está na pasta `.agents/` dela (regras, skills, hooks, plugins e servidores MCP; também a antiga `.agent/`), e nenhuma opção desliga isso. Um projeto revisado não pode dar ordens a quem o revisa, então esses arquivos da raiz do projeto não entram na cópia que o agente lê. Eles ficam retidos para este agente, como um arquivo sensível fica retido para qualquer modelo: o resultado lista cada um com o motivo, e a revisão ainda pode terminar completa. Para que eles sejam revisados, escolha outro provedor. Arquivos com esses nomes em subpastas são arquivos comuns para o `agy` e são revisados normalmente.
- **As pastas acima da revisão.** O `agy` também segue esses arquivos nas pastas acima daquela em que começa, até a raiz de um repositório Git. A pasta de dados normalmente fica fora de qualquer repositório. Quando a sua fica dentro de um que tem esses arquivos, a revisão não começa e diz quais são: coloque a pasta de dados em outro lugar com `JGATES_HOME`.
- **Modelos.** A lista mostra exatamente o que o `agy models` informa para a sua conta. O esforço de raciocínio faz parte do nome de cada modelo (por exemplo `gemini-4-neon-high`), então não há um ajuste de esforço separado.
- **Versão e instalação.** Antigravity CLI 1.5.28 ou mais novo, o primeiro com `agy login` e `agy login --status`; atualize com `agy update`. Instale com o script do Google, da [página de instalação](https://antigravity.google/docs/install/): `irm https://antigravity.google/cli/install.ps1 | iex` no PowerShell, ou `curl -fsSL https://antigravity.google/cli/install.sh | bash` no macOS e no Linux.

### OpenCode

O `opencode` é o CLI do OpenCode. Cada etapa de uma revisão inicia o `opencode run` como um processo separado, num servidor só dele (`--standalone`), e o próprio agente faz a revisão, lendo os arquivos com as ferramentas do OpenCode.

- **Login.** Rode `opencode auth login` num terminal, ou use **Entrar**, que abre esse terminal. O OpenCode guarda os logins na pasta de dados dele (`~/.local/share/opencode`, ou a que `XDG_DATA_HOME` indicar), que uma revisão compartilha com você. O JGates pergunta com `opencode auth list --standalone` e guarda só se existe um login. Todo comando do OpenCode que o JGates roda usa um servidor só dele (`--standalone`): ele nunca inicia nem usa o serviço em segundo plano do seu OpenCode.
- **Somente leitura, pelas permissões do próprio CLI.** Cada sessão de revisão roda como um agente definido só para ela (na variável `OPENCODE_CONFIG_CONTENT` do processo, nunca salva). Um agente do OpenCode começa podendo tudo, então as regras deste primeiro negam tudo (editar, o shell, a web, subagentes, skills, perguntas, ferramentas MCP) e depois permitem três coisas dentro da pasta da revisão: ler um arquivo ou uma pasta, encontrar caminhos e buscar texto. O OpenCode lê fora da pasta em que começa sem perguntar, então isso também é negado. Nada é aprovado automaticamente e nenhuma regra pergunta, porque ninguém poderia responder. Uma ferramenta negada nem é oferecida ao modelo. Quando o modelo pede um caminho fora da pasta, o OpenCode recusa a chamada e a sessão continua; o JGates não aproveita a resposta de uma sessão assim: a revisão para com um erro que diz qual foi a chamada e onde está o log daquela sessão.
- **A sua configuração do OpenCode não é carregada.** O OpenCode não tem opção para ignorar a pasta de configuração global dele (`~/.config/opencode`: o `AGENTS.md`, o `opencode.json` com instruções, plugins e servidores MCP, e os agentes, comandos e skills). Por isso o JGates inicia todo processo do OpenCode (uma revisão, o estado do login, a lista de modelos) com uma pasta de configuração só dele, que ele mantém vazia: `OPENCODE_CONFIG_DIR` aponta para `agent-cli/opencode-config` na [pasta de dados](data-folder.pt-BR.md) do JGates. Ele também define `OPENCODE_DISABLE_CLAUDE_CODE=1` (sem `CLAUDE.md` e sem nada de `~/.claude`), e repassa só as variáveis de ambiente que todo processo do JGates recebe e as que dizem onde o OpenCode guarda os dados dele: as suas variáveis `OPENCODE_*` não chegam a ele. O OpenCode ainda encontra as skills de `~/.agents/skills`; o agente de revisão nega toda skill, o que as esconde do modelo. Por isso dois tipos de provedor não ficam disponíveis numa revisão: um que você definiu só no seu próprio `opencode.json`, e um que o OpenCode alcança só por uma variável de ambiente (uma chave de API, credenciais da AWS). Entre no provedor com `opencode auth login`.
- **Os arquivos de instruções do projeto.** O JGates define `OPENCODE_DISABLE_PROJECT_CONFIG=1`, então o OpenCode não carrega nada da pasta em que começa nem das pastas acima dela (`AGENTS.md`, `opencode.json`, `.opencode/`, `.agents/`, `.claude/`). Esses arquivos do projeto ficam na cópia que o agente lê, como arquivos comuns a revisar. Um caso não tem opção: quando o OpenCode lê um arquivo ou lista uma pasta, ele anexa à resposta, como instruções, todo `AGENTS.md` que existe entre aquele lugar e a pasta em que começou. Então um `AGENTS.md` dentro de uma subpasta não entra na cópia. Ele fica retido para este agente: o resultado o lista com o motivo, e a revisão ainda pode terminar completa. Para que ele seja revisado, escolha outro provedor.
- **Uma configuração para o computador inteiro.** O OpenCode também carrega a pasta de configuração que um administrador mantém para todos os usuários (`%ProgramData%\opencode`, `/Library/Application Support/opencode` ou `/etc/opencode`), e nenhuma variável desliga isso. Quando essa pasta tem uma configuração, a revisão não começa e diz qual é o arquivo: escolha outro provedor.
- **As pastas acima da revisão.** O OpenCode trata o repositório Git em volta da pasta em que começa como o projeto dele, e as ferramentas de busca dele leem esse repositório inteiro. A pasta de dados normalmente fica fora de qualquer repositório. Quando a sua fica dentro de um, a revisão não começa e diz qual é: coloque a pasta de dados em outro lugar com `JGATES_HOME`.
- **Modelos.** A lista mostra exatamente o que o OpenCode informa nesse mesmo ambiente, então todo modelo mostrado é um que a revisão consegue usar. Escolha uma variante do modelo para definir o esforço de raciocínio.
- **Sessões.** Cada etapa é uma sessão do OpenCode. O OpenCode a guarda na pasta de dados dele como uma sessão arquivada chamada "Semantic gate review", então ela não aparece nas suas listas de sessões.
- **Versão e instalação.** OpenCode 2.3.0 ou mais novo (o OpenCode 1 não é aceito); atualize com `opencode upgrade`. Instale com `npm install -g @opencode/cli` (o pacote `opencode-ai` é o OpenCode 1). Isso foi verificado com o OpenCode 2.3.0 no Windows. No macOS e no Linux o JGates faz o mesmo, mas não foi testado lá.

### Seus padrões e a escolha do projeto

A tela **Provedores e chaves** (`#/semantic/providers`, acessada pela área Revisar com IA) guarda os **padrões para todos os projetos desta máquina**: as chaves de API, o modelo padrão de cada provedor e as conexões com um gateway. Eles ficam fora dos projetos. A escolha do próprio projeto, feita na etapa **Quem revisa** de uma nova revisão, fica no `jgates.yml` dele e vence esses padrões, campo a campo (veja a precedência abaixo). A tela avisa isso no topo e leva a essa etapa.

## Configurar o provedor pelo terminal

```bash
jgates api GET /api/providers/codex-cli/models --cwd . --json
jgates api GET /api/semantic --cwd . --json
jgates api PUT /api/config/semantic/provider --cwd . --body-file semantic-provider.json --json
```

No corpo, use em `expectedRevision` o valor de `form.revision` retornado por `GET /api/semantic` e envie `provider`, `model` e o `reasoningEffort` ou `variant` que o provedor suporta. Salvar um provedor não liga um projeto desativado: envie também `"enable": true` para ligar a revisão por IA. Consulte os esquemas de gravação com `jgates api routes /api/config/semantic --json`. Para versionar a configuração, escreva os mesmos campos em `extensions.semantic-gate` no `jgates.yml`. Omita os campos que devem herdar o padrão. No OpenCode, use em `variant` o nome exato que o catálogo informa para o modelo.

O catálogo vem da CLI instalada ou da API do provedor. Codex e OpenCode informam opções específicas por modelo. A ajuda do Claude Code lista os esforços aceitos pela CLI como um todo. Os provedores via API informam opções por modelo quando o catálogo inclui esse dado. Um servidor local em execução mantém as consultas bem-sucedidas em cache por até 30 minutos. Use `--server` para compartilhar esse cache pela CLI e `?refresh=1` para consultar novamente.

## A chave de API

A configuração guarda **só o nome** da variável (`apiKeyEnv`, ou o nome padrão do provider da tabela abaixo), nunca o valor. Há três formas de dar a chave:

1. **Login do CLI.** Os providers de CLI (`codex-cli`, `claude-code`, `opencode`, `antigravity-cli`) usam o login do próprio CLI e não precisam de chave; a etapa **Quem revisa** mostra se cada um está instalado e com login, e **Entrar** roda o comando de login do próprio CLI.
2. **Variável de ambiente.** Defina a variável no ambiente que inicia a revisão por IA. No pipeline, injete-a como segredo na etapa que executa `jgates semantic run`.
3. **Cofre do usuário.** Grave a chave uma vez pela tela **Revisar com IA > Provedores e chaves** do `jgates ui` ou com o `jgates secrets`, e ela vale para todos os projetos da sua máquina. O cofre fica fora de qualquer projeto (veja [a segurança](security.pt-BR.md#o-cofre-de-chaves-do-usuário)), e a variável de ambiente, quando existe, vence o cofre.

```bash
jgates secrets set <NAME>
jgates secrets test <NAME>
jgates secrets unset <NAME>
```

O `set` lê o valor do terminal sem mostrá-lo, ou do stdin quando não é um terminal (`printf %s "$CHAVE" | jgates secrets set <NAME>`); o valor nunca é aceito como argumento. O `jgates secrets list` mostra cada nome com o estado (definida ou ausente), a origem (ambiente, cofre ou nenhuma) e a data da última gravação, nunca o valor: o texto mostra `********`, e o JSON nem isso. O `test` lista os modelos do provider com a chave, sem mandar prompt nem gastar token (para o `openai-compatible`, com o endereço em `SEMANTIC_GATE_BASE_URL`).

Pela tela, cada provider e cada conexão mostra a chave dele com o estado: `********` e a data da gravação, a variável de ambiente que vale, ou ausente. **Gravar chave** e **Trocar chave** abrem um campo de senha sem autocompletar, que volta vazio depois de salvar; **Remover chave** pede confirmação; **Testar** lista os modelos do provider com a chave, sem gastar token. Quando a variável de ambiente está definida, a tela avisa que ela tem precedência. A tela nunca mostra o valor guardado, e no modo governado ou editando a política de CI ela só lê.

O valor do cofre só entra no ambiente de quem declara o nome: o provider de uma revisão (`apiKeyEnv` ou o nome padrão do provider) e as ferramentas externas de PII que listam o nome em `passEnv`. Nenhum outro processo recebe o valor, e ele não aparece no `result.json`, nos logs nem nos eventos.

## Os providers

A tabela foi conferida contra a documentação oficial de cada provider em 27/10/2026. Os modelos de exemplo eram ids atuais nessa data; use o que você tem. Todo provider roda o mesmo tipo de revisão: o modelo lê o código com ferramentas só de leitura.

| Provider | O que o semantic gate chama | O que precisa | Modelo de exemplo |
| --- | --- | --- | --- |
| `openrouter` | `https://openrouter.ai/api/v1/chat/completions`, com ferramentas | `OPENROUTER_API_KEY` | `anthropic/claude-sonnet-5.5` |
| `openai` | `https://api.openai.com/v1/chat/completions`, com ferramentas | `OPENAI_API_KEY` | `gpt-6-astra` |
| `anthropic` | `https://api.anthropic.com/v1/messages`, versão da API `2026-10-21`, com ferramentas | `ANTHROPIC_API_KEY` (ou `CLAUDE_API_KEY`) | `claude-opus-5-5`, `claude-sonnet-5-5` |
| `openai-compatible` | `<baseUrl>/chat/completions`, com ferramentas | `baseUrl` e `SEMANTIC_GATE_API_KEY` (ou a variável de `apiKeyEnv`) | o nome que o servidor expõe |
| `opencode-api` | `https://opencode.ai/inference/openai/v1/chat/completions` (OpenCode Zen), com ferramentas | `OPENCODE_API_KEY` | `kimi-k3` |
| `codex-cli` | `codex exec --sandbox read-only --skip-git-repo-check --cd <pasta> [-m <modelo>] -` | Codex CLI 0.122.0 ou mais novo, com login feito | `gpt-6-astra` |
| `claude-code` | `claude --print --output-format json [--model <modelo>] --tools Read,Grep,Glob --strict-mcp-config --safe-mode` | Claude Code 2.1.169 ou mais novo, com login feito | `sonnet`, `claude-sonnet-5-5` |
| `opencode` | `opencode run --standalone --archived --agent semantic-gate-investigation [--model <modelo>[#<variante>]] --format json` | OpenCode 2.3.0 ou mais novo, com login no provedor do modelo (`opencode auth login`) | `opencode/kimi-k3` |
| `antigravity-cli` | `agy --input-format stream-json --output-format stream-json [--model <modelo>] --disable-slash-commands --settings <permissões da sessão>` | Antigravity CLI 1.5.28 ou mais novo, com login feito | um nome do `agy models`, como `gemini-4-neon-high` |

- **Outro servidor.** Um servidor que fala o formato de chat completions da OpenAI com chamada de ferramentas (um gateway como o LiteLLM ou o vLLM, ou o Ollama em `/v1`) é usado com o `openai-compatible` ou com uma [conexão](#preferências-e-conexões).
- **Temperatura.** Nunca é enviada: vale o padrão do modelo. Os modelos de raciocínio atuais (OpenAI a partir do GPT-5, Claude a partir do 4.7) recusam um valor fora do padrão, e a versão `2026-10-21` da API da Anthropic removeu o parâmetro.
- **OpenCode Zen.** O `opencode-api` fala com os modelos que o Zen serve por chat completions (Kimi, GLM, DeepSeek, Qwen Max e os gratuitos). Os modelos Claude, GPT e Gemini do Zen usam outros formatos de API; para eles, use o CLI `opencode`.
- **O prompt dos CLIs vai pela entrada padrão.** Um prompt de revisão passa com folga do limite de um argumento (128 KiB no Linux; 32 KiB para a linha de comando inteira no Windows). O `opencode` sem subcomando abre a interface; o modo sem interface é o `opencode run`. O `antigravity-cli` lê o prompt da entrada padrão como uma única mensagem NDJSON (`--input-format stream-json`); o prompt nunca é um argumento.
- **Versão dos CLIs.** Antes da revisão, o JGates roda `<cli> --version`. Se o CLI não está instalado, se a versão não pode ser lida ou se ela é mais velha que a mínima da tabela, a revisão para sem chamar o modelo (estado `unavailable`) e a mensagem traz a versão encontrada, a mínima e o comando para atualizar: `npm install -g @openai/codex@latest`, `claude update`, `opencode upgrade` ou `agy update`.
- **Os CLIs não editam o projeto.** O `claude-code` roda só com as ferramentas embutidas de leitura (`Read`, `Grep` e `Glob`; as de edição, de shell e de rede são negadas) e sem servidores MCP. O `opencode` roda com o agente `semantic-gate-investigation`, cujas regras só permitem ler dentro da pasta da revisão (veja [OpenCode](#opencode)). O `codex-cli` roda com `--sandbox read-only`. O `antigravity-cli` roda com regras de permissão próprias em cada sessão: ler é permitido dentro da pasta da revisão, e gravar, rodar comandos de shell, acessar URLs e usar ferramentas MCP é negado (veja [Antigravity CLI](#antigravity-cli)).

## Preferências e conexões

As preferências de providers são suas, não do projeto: ficam no `config.json` global do `semantic-gate`, ao lado do cofre (`SEMANTIC_GATE_HOME`, senão `%APPDATA%\semantic-gate` no Windows, senão `$XDG_CONFIG_HOME/semantic-gate`), e valem para todos os projetos da máquina. Elas guardam, por provider conhecido, a base URL (a do provider, trocável por um proxy), o modelo padrão e o nome da chave; e **conexões com nome** do tipo `openai-compatible` (um gateway: LiteLLM, vLLM, um proxy do time, o Ollama em `/v1`), com base URL, nome da chave no cofre, modelo padrão e cabeçalhos extras sem segredo. Um projeto usa uma conexão com `provider: <nome>`.

```bash
jgates providers set <provider> --base-url <url> --model <model> --key-env <NAME>
jgates providers add <name> --base-url <url> --model <model> --key-env <NAME> --header X-Team=core
jgates providers test <name>
jgates providers remove <name>
```

- O `jgates providers list` mostra cada provider e cada conexão com o valor de cada campo e de onde ele vem (sua preferência ou o padrão do provider), e o estado da chave (definida no ambiente ou no cofre, ou ausente), nunca o valor. Com `--json`, cada campo é `{ "value", "origin" }`.
- O `set` muda um provider conhecido ou uma conexão; um valor vazio (`--model ""`) remove o campo e volta ao padrão. O `remove` apaga uma conexão, ou as preferências de um provider conhecido.
- O `test` lista os modelos do provider ou da conexão com a base URL, os cabeçalhos e a chave das preferências, sem mandar prompt nem gastar token.
- **Precedência, campo a campo:** o valor do projeto (`jgates.yml`), depois a sua preferência, depois o padrão do provider. Um projeto pode fixar só o modelo e herdar a base URL e a chave das suas preferências. O estado da revisão por IA (o cartão dela em **Projeto > Ferramentas** e `semanticRun.outcome.effective` no resultado de uma revisão) mostra de onde veio cada valor: `project`, `user`, `default` ou `unset`.
- **Configuração no pipeline.** Execute `jgates semantic run` em uma etapa própria. Em um pipeline sem conexões pessoais, configure um gateway compatível com OpenAI usando `provider: openai-compatible` e `baseUrl` no projeto.
- **O nome de uma conexão** tem letras minúsculas, dígitos e `-` (`^[a-z0-9][a-z0-9-]{0,62}$`) e não pode ser o de um provider conhecido (`openai`, `claude`, `codex-cli`...). A chave dela é a variável de `--key-env`; sem ela, `<NOME>_API_KEY` (para `litellm-local`, `LITELLM_LOCAL_API_KEY`), e uma conexão sem chave definida chama o gateway sem `Authorization`.
- **Segurança.** A base URL é `http` ou `https`, sem usuário, senha, query nem fragmento; `http` só vale para loopback (`localhost`, `127.0.0.0/8`, `::1`) ou com a confirmação explícita `--allow-http`, porque a chave iria em texto claro. Mudar a base URL apaga a confirmação dada para a anterior. Um cabeçalho extra com nome de credencial (`Authorization`, `Cookie`, `*-key`, `*-token`, `*-secret`) ou com valor `Bearer ...` é recusado: a credencial vai no cofre. Cada campo recusado vem na mensagem com o nome dele (`baseUrl`, `headers.X-Api-Key`, `name`), e nada é gravado.
- **Pela interface.** A tela **Revisar com IA > Provedores e chaves** (padrões para todos os projetos) faz o mesmo que o `jgates providers`, mostra também se cada CLI está instalado e com login e deixa escolher o modelo padrão dele: Configurar (base URL, modelo padrão, com a lista de modelos do provider quando a chave está definida, nome da chave e cabeçalhos), Testar, Acrescentar conexão e Remover conexão. No projeto, o cartão do semantic gate em **Ferramentas** edita os campos essenciais do `extensions.semantic-gate` (ligado, provider ou conexão, modelo, limites e a base URL opcional) com o motor de formulários: o arquivo é a fonte, cada mudança é um patch mínimo do `jgates.yml` e um arquivo que mudou no meio é um conflito de revisão. O mascaramento continua no arquivo.

## Um gateway (LiteLLM ou outro)

O semantic gate não embute o LiteLLM nem outro gateway. Ele traria o Python e muitas dependências para uma ferramenta que hoje é Node sem dependências, e é mais um servidor para operar; o LiteLLM também já teve versões maliciosas publicadas no PyPI (1.82.7 e 1.82.8, em 24/03/2026). Quem quer um ponto central para chaves, cotas, logs ou troca de modelo roda o gateway à parte e cria uma conexão para ele (ou aponta o provider `openai-compatible` para ele no projeto).

Com o proxy do LiteLLM, por exemplo:

```yaml
# config.yaml do proxy
model_list:
  - model_name: revisao
    litellm_params:
      model: anthropic/claude-sonnet-5-5
      api_key: os.environ/ANTHROPIC_API_KEY
```

```bash
litellm --config config.yaml   # escuta em http://0.0.0.0:4000
```

Crie a conexão uma vez, com o `model_name` do gateway, e grave a chave do gateway (a master key ou uma chave virtual, não a do fabricante) no cofre com `jgates secrets set LITELLM_API_KEY`:

```bash
jgates providers add litellm-local --base-url http://localhost:4000/v1 --model <model_name> --key-env LITELLM_API_KEY
```

O `jgates providers test litellm-local` confere o endereço e a chave listando os modelos que o gateway expõe. Cada projeto passa a usar a conexão pelo nome:

```yaml
# jgates.yml
extensions:
  semantic-gate:
    provider: litellm-local
```

O projeto pode fixar um `model` diferente do padrão da conexão. Sem conexão, o mesmo fica no projeto: `provider: openai-compatible`, `baseUrl: http://localhost:4000/v1`, `model: revisao` e `apiKeyEnv: LITELLM_API_KEY` (a forma do CI, que não lê as preferências). Qualquer outro gateway com `/chat/completions` e `/models` no formato da OpenAI funciona do mesmo jeito.

Fixe a versão do gateway e confira de onde vêm o pacote ou a imagem. O gateway recebe o mesmo contexto que o provider, já mascarado: confie nele como confiaria no provider.

## O que o provider recebe

O modelo nunca recebe o projeto inteiro de uma vez. Em cada etapa ele pede para listar, buscar ou ler arquivos, e o JGates decide cada pedido antes que algo saia (um agente de linha de comando lê uma cópia que o JGates prepara com as mesmas regras). Nesta ordem:

1. um arquivo fora do escopo da revisão é recusado;
2. arquivos que costumam guardar segredos (`.env`, `.npmrc`, chaves e certificados, `~/.aws/credentials`) nunca são lidos, qualquer que seja a configuração;
3. a lista `excludes` tira o que você quiser, e a lista `include`, quando existe, deixa entrar só os caminhos dela;
4. segredos reconhecidos (valores de atribuições como `api_key`, `token` ou `password`, e chaves privadas) viram um marcador, sempre;
5. as entidades de PII ligadas e os seus padrões viram `[MASKED:<rótulo>]`.

O provider não vê um segredo reconhecido nem um valor das entidades ligadas. O resultado lista cada leitura recusada com o motivo.

### Por que não existe "mascarar tudo"

Mascarar exige reconhecer o que é sensível, e isso só se faz por padrões ou por outro programa que leia os dados (outro terceiro). Mascarar todo literal deixaria a revisão sem sentido. Como todo mascaramento por padrão, o do JGates não pega tudo: a garantia total é não enviar o arquivo, com `excludes` ou com a lista `include`.

### Configurar o mascaramento

```yaml
extensions:
  semantic-gate:
    provider: openai
    apiKeyEnv: MINHA_CHAVE_DE_API
    include: ["src/**"]          # opcional: só estes caminhos vão ao provider
    excludes: ["src/fixtures/**"]
    masking:
      pii:                       # cada entidade liga e desliga; o que não está aqui fica no padrão
        cpf: false
        ip-address: true
      patterns:                  # expressões regulares próprias; o trecho casado vira [MASKED:<label>]
        - id: employee-id
          regex: "EMP-\\d{6}"
          label: employee-id     # opcional: o padrão é o id
          flags: "i"             # opcional: i, m, s e u
      onMatch: mask              # mask (padrão) ou block
```

- `masking.pii`: `cpf`, `cnpj`, `credit-card`, `phone` e `email` vêm ligadas; `ip-address` vem desligada, porque o código tem muitos IPs que não são dado pessoal. Qualquer uma pode ser desligada. O e-mail e o IP são reconhecidos só aqui: o detector de PII do gate ainda não os conhece. Casos de fronteira: `@scope/pacote`, `pacote@1.2.3`, `usuario@localhost` e `icone@2x.png` não são e-mail; um remoto SSH como `git@host.com:org/repo.git` é mascarado, e uma versão com quatro partes (`1.2.3.4`) também, quando `ip-address` está ligada.
- `masking.patterns`: o `id` é único; a regex não pode casar com um texto vazio.
- Segredos e a exclusão dos arquivos de segredo não se desligam: os padrões só acrescentam.
- `masking.onMatch: block`: um arquivo em que o mascaramento acha algo não é enviado de forma alguma, nem mascarado. A leitura é recusada com `MASKING_BLOCKED`, o resultado lista o arquivo, e a revisão segue com o que ela pode ler.
- `masking.tools` nomeia [ferramentas externas de PII](#ferramentas-externas-de-pii). Elas trabalham sobre uma cópia de arquivos inteiros e não podem ser aplicadas a cada leitura de uma revisão: com uma ferramenta listada ali, nenhuma revisão começa (`MASKING_TOOLS_UNSUPPORTED`) e nada é enviado.
- Uma regex inválida, um id repetido ou uma ferramenta que não existe em `.jgates/pii.yml` deixam o bloco inválido, com o caminho do campo (por exemplo `extensions.semantic-gate.masking.patterns[0].regex`), e nada é enviado.
- O desfecho de uma revisão (`semanticRun.outcome.context.masked` no `result.json` dela) traz a contagem por rótulo (entidades, `secret` e padrões), nunca os valores.
- O `jgates ci` não roda o semantic gate. Uma revisão aceita a pasta da configuração separada do projeto, para que, num uso governado, o `jgates.yml`, o `.jgates/pii.yml` e as [instruções](#as-instruções-de-uma-revisão) venham só da política.

### Ferramentas externas de PII

Uma ferramenta externa de PII serve ao `jgates pii check` e ao `jgates pii fix` (veja [segurança](security.pt-BR.md)); uma revisão por IA não pode usar uma. Uma ferramenta é definida uma vez, em `.jgates/pii.yml`, e usada por nome:

```yaml
# .jgates/pii.yml
schemaVersion: 1
tools:
  corp-dlp:
    command: node
    args: ["{configDir}/tools/corp-dlp-adapter.mjs"]
    timeoutSeconds: 30           # padrão 60
    passEnv: [CORP_DLP_TOKEN]    # variáveis repassadas, só pelo nome
```

A ferramenta roda sem shell, com um ambiente mínimo (`PATH`, `HOME`, idioma, pasta temporária) mais o `passEnv` (um nome que falta no ambiente vem do [cofre do usuário](#a-chave-de-api), só para essa ferramenta). O diretório de trabalho é a cópia, não o projeto: `{configDir}` em `command` e `args` vira a pasta da configuração.

O contrato:

- O JGates escreve uma cópia dos arquivos numa pasta temporária, com a mesma árvore de caminhos relativos, e roda a ferramenta com essa pasta como diretório de trabalho e em `JGATES_MASK_DIR`. `JGATES_MASK_FILES` aponta para um arquivo, fora da pasta, com um caminho relativo por linha. `JGATES_MASK_MODE` diz o uso: `check` (só detectar: nada pode mudar) ou `fix` (corrigir a cópia de arquivos do projeto).
- A ferramenta edita os arquivos no lugar e, no fim, escreve no stdout uma linha JSON, o status (schema em `jgates/schemas/pii/mask-tool-status.schema.json`):

  ```json
  {"jgatesMask":1,"status":"ok","detected":true,"changed":true,"counts":{"employee-id":3},"files":["src/app.js"],"message":"3 ids"}
  ```

  `counts`, `files` (os arquivos em que achou algo) e `message` são opcionais. Sucesso é saída 0 com `status: "ok"`; outra saída ou `status: "error"` é erro. A mensagem não pode trazer um valor sensível: o JGates mascara nela os formatos embutidos (CPF, CNPJ, cartão, telefone, e-mail) e os segredos antes de mostrá-la, mas um valor de formato próprio não é reconhecido, e a mensagem é cortada em 300 caracteres.
- O JGates confere o que a ferramenta fez: só os arquivos listados podem mudar, nenhum arquivo é criado ou apagado, nenhum link; `changed` precisa bater com o que mudou, e `changed: true` exige `detected: true`. No modo `check`, qualquer mudança é inconsistente.
- Várias ferramentas rodam em ordem, cada uma sobre o resultado da anterior.
- Sem garantia, nada do que a ferramenta fez é usado: erro, tempo esgotado, saída sem o status, status inválido ou inconsistente, ou arquivo fora da lista mexido dão o código `MASKING_COMMAND_FAILED`; no modo `fix`, `detected: true` com `changed: false` dá `MASKING_UNRESOLVED` (a ferramenta achou algo que não tratou).

Uma CLI que já existe e não fala esse status entra por um adaptador: um script curto que chama a CLI e traduz o resultado. Um exemplo em Node, sem dependências, para uma CLI hipotética `corp-dlp scan --json <arquivo>` que responde `{"findings":[{"start":10,"end":21,"type":"employee-id"}]}`:

```js
// tools/corp-dlp-adapter.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const dir = process.env.JGATES_MASK_DIR;
const mode = process.env.JGATES_MASK_MODE; // check | fix
const files = fs.readFileSync(process.env.JGATES_MASK_FILES, "utf8").split(/\r?\n/).filter(Boolean);
const counts = {};
const found = [];
let changed = false;
try {
  for (const file of files) {
    const full = path.join(dir, file);
    const report = JSON.parse(execFileSync("corp-dlp", ["scan", "--json", full], { encoding: "utf8" }));
    if (report.findings.length === 0) continue;
    found.push(file);
    let text = fs.readFileSync(full, "utf8");
    // From the end, so the earlier positions stay valid.
    for (const f of [...report.findings].sort((a, b) => b.start - a.start)) {
      counts[f.type] = (counts[f.type] ?? 0) + 1;
      text = text.slice(0, f.start) + `[MASKED:${f.type}]` + text.slice(f.end);
    }
    if (mode !== "check") {
      fs.writeFileSync(full, text);
      changed = true;
    }
  }
  console.log(JSON.stringify({ jgatesMask: 1, status: "ok", detected: found.length > 0, changed, counts, files: found }));
} catch {
  console.log(JSON.stringify({ jgatesMask: 1, status: "error", detected: false, changed: false, message: "corp-dlp failed" }));
  process.exitCode = 1;
}
```

## As instruções de uma revisão

O que cada método diz ao modelo (o objetivo, os critérios e as instruções de cada etapa) faz parte do JGates, e um projeto pode substituir ou estender esse texto com arquivos em `.jgates/ai-review/`. O `jgates semantic prompts` lista cada parte e diz quais o projeto mudou. Veja [personalizar o que a IA verifica](semantic-methods.pt-BR.md#personalizar-o-que-a-ia-verifica).

## Opções da revisão

Além dos métodos, do rigor, do orçamento, dos limites de contexto e do escopo, uma revisão tem opções, cada uma com um conjunto fixo de valores e um padrão para cada rigor. Uma opção é uma escolha da execução: é escolhida quando a revisão começa, não é uma configuração do provedor. Uma opção marcada como salva também pode ter um padrão do projeto, que é configuração salva no `jgates.yml`:

```yaml
extensions:
  semantic-gate:
    provider: anthropic
    defaults:
      <opção>: <valor>
```

O valor que a revisão usa é resolvido uma vez, nesta ordem:

1. **Política.** O `.jgates/policy.yml` pode exigir um valor ou proibir alguns. No uso governado decide a pasta da política; fora dele, a política da pasta de onde a configuração é lida. Uma política só torna a revisão mais rígida. Cada opção ordena os seus valores do menos ao mais rígido (Validação de testes: `off`, `generate`, `validate`, `compare`; as duas formas de avaliar são igualmente rígidas). Um valor exigido vale quando é pelo menos tão rígido quanto o valor que a revisão usaria sem ele, e um pedido ou um padrão do projeto abaixo dele é recusado; um pedido ainda pode escolher um valor mais rígido. Um valor proibido vale enquanto um valor pelo menos tão rígido continua permitido. Um valor da política que deixaria a opção menos rígida (`require: off` numa revisão profunda, proibir `compare`) é aceito e não aplicado: o valor mais rígido fica, e a prévia, o resultado, o `jgates semantic plan` e todas as cópias do relatório dizem isso. Uma revisão que pede um valor proibido, ou um padrão do projeto que a política recusa, não começa, com o código `SEMANTIC_POLICY_OPTION`. Uma política que proíbe o padrão de uma opção sem dizer um valor pelo menos tão rígido para usar é recusada como `SEMANTIC_POLICY_INVALID`. As mesmas regras valem numa revisão como Contributor.
2. **Pedido.** O que a pessoa escolheu para esta revisão.
3. **Projeto.** O padrão no `jgates.yml`.
4. **Padrão.** O padrão da própria opção no rigor escolhido.

```yaml
# .jgates/policy.yml
schemaVersion: 1
semantic:
  options:
    <opção>:
      require: <valor>      # ou: forbid: [<valor>, ...]
```

Onde você vê e define:

- **Tela de preparação.** Cada opção é uma escolha. O primeiro valor, "herdar", não envia nada, e diz qual valor vale e de onde ele vem. Uma escolha fica lembrada como padrão da próxima preparação. Uma opção que a política fixa mostra o valor e o motivo.
- **Prévia e resultado.** Cada opção em vigor, com a sua origem e o valor da política que não foi aplicado, se houver. A execução guarda os mesmos valores no seu `request.json` e no seu `result.json`.
- **Histórico.** Cada revisão de **Revisar com IA > Histórico** lista as opções com que rodou, uma linha cada com a sua origem, como o seu `result.json` as registra (`options` de cada item de `GET /api/semantic/runs`).
- **Card do semantic gate.** Um campo por opção salva, para o padrão do projeto.
- **Terminal.** Uma flag por opção, no `jgates semantic plan|run` e numa execução combinada `jgates run --gates quality,semantic`. O `jgates semantic plan` mostra cada opção com a sua origem. Uma opção ou um valor desconhecido é recusado, nunca ignorado. O `--resume` não aceita opção: a revisão retomada envia as opções da revisão que ela continua.
- **API.** `options` nos corpos de `POST /api/semantic/scope/preview`, `POST /api/semantic/runs`, `POST /api/sequence/plan` e `POST /api/sequences`, só com as opções escolhidas. `GET /api/semantic/options` lista as opções com o valor que uma revisão herda, a sua origem, o motivo da trava e os valores permitidos.

Uma revisão iniciada pela interface começa com o plano que ela mostrou: quando a política, as configurações ou os arquivos mudaram entre a prévia e o início, ela não começa e diz `SEMANTIC_PLAN_CHANGED`. Abra a prévia de novo. Numa execução combinada (`jgates run --gates quality,semantic`) as opções fazem parte das configurações de IA às quais a execução fica vinculada.

## O resultado

Uma revisão grava o seu próprio `result.json` (gate `semantic`), com a decisão, os achados e, em `semanticRun.outcome`, como a revisão correu. O estado do desfecho é um destes:

| Estado | Significa |
| --- | --- |
| `completed` | A revisão rodou: a conclusão traz o veredito e os achados, cada um com a sua confirmação. |
| `not-configured` | Não há provider configurado, ou a configuração é inválida. |
| `unavailable` | O provider não respondeu ou recusou, ou a revisão não pode rodar como está; o `code` diz por quê quando a causa tem um. |
| `timeout` | Uma chamada passou do `timeoutSeconds`. |
| `budget-exhausted` | A revisão parou antes de concluir o trabalho obrigatório: o orçamento acabou, ou uma etapa ou um achado ficou sem resolver. |
| `blocked` | A revisão foi recusada antes de começar: um arquivo das instruções do projeto não pode ser usado (`code: SEMANTIC_INSTRUCTIONS_INVALID`), ou a execução a retomar não corresponde mais (`code: RESUME_NOT_APPLICABLE`). |
| `invalid` | O modelo respondeu, mas a saída veio vazia, malformada ou não passou na validação. |

Os códigos de uma revisão `unavailable` incluem `MASKING_TOOLS_UNSUPPORTED` (o projeto lista ferramentas externas de PII em `masking.tools`) e `METHOD_NOT_APPLICABLE` (o método não se aplica a este escopo).

`semanticRun.outcome.effective` traz o provider em vigor (`kind`: `provider`, `connection`, `other` ou `unknown`), se as preferências foram lidas (`preferences`: `used` ou `ignored`) e, para `baseUrl`, `model` e `apiKeyEnv`, o valor e a origem (`project`, `user`, `default` ou `unset`), além dos nomes dos cabeçalhos extras de uma conexão.

Só é favorável uma revisão concluída que examinou tudo o que devia e não achou nada que bloqueie; qualquer outro estado nunca é. Uma revisão nunca aprova nem reprova uma validação: a decisão dela não vale fora da própria execução. A interface mostra o estado da revisão por IA num cartão em **Projeto > Ferramentas**, que edita os campos essenciais como descrito em [preferências e conexões](#preferências-e-conexões).

O que o checkout não contém é dito em voz alta. Um ponteiro do Git LFS lido como ponteiro (num commit, ou num checkout que nunca baixou o conteúdo), um submódulo não inicializado, um caminho que o checkout esparso deixa de fora e um link (nunca seguido) viram, cada um, uma lacuna `NOT_HELD_BY_CHECKOUT` de todo método cujo escopo os contém. Um arquivo do working tree que o Git LFS já trocou pelo conteúdo é um arquivo comum. Fora o link, uma entrada assim deixa a revisão incompleta só quando está no foco do método. Um clone raso é um aviso (`SCOPE_SHALLOW_CLONE`), não um bloqueio. O cartão Trace mostra as unidades examinadas sobre o total e o número de lacunas; a seção **O que a revisão não cobriu**, sob Trace, conta unidades e arquivos separados, cada um com o próprio total, lista essas entradas com os métodos que elas afetam e os achados cuja busca de variantes não rodou. Uma auditoria de segurança que não terminou abre o `REPORT.md` com "X de Y unidades examinadas; A de B arquivos lidos", e o relatório diz que o método não consultou nenhum alerta de dependência: isso é das verificações de dependências do Quality e do método de avaliação da cadeia de suprimentos.

Um resultado do Quality gravado por uma versão anterior pode trazer um bloco `semantic` (a revisão que o `jgates run` podia anexar naquela época). O JGates continua abrindo esses resultados; nenhuma execução grava mais esse bloco.

## Tentar reproduzir um achado

Um achado que uma execução Semantic não conseguiu resolver continua `needs-validation`. Depois você pode pedir ao JGates que tente reproduzi-lo: no relatório da revisão por IA (a tela da execução quando ela termina, ou **Revisar com IA > Histórico** e então a execução), cada achado `needs-validation` de um método que lê o código tem **Tentar reproduzir**, e o topo da lista tem **Tentar reproduzir todos (N)**. Nada começa nesse clique: antes, uma confirmação diz quantos achados serão tentados, o máximo de chamadas ao modelo que a tentativa pode gastar e que ela roda os testes do projeto em um contêiner sem rede. Só **Confirmar e iniciar** começa uma execução Semantic do método `confirm-by-reproduction` (veja [os métodos Semantic](semantic-methods.pt-BR.md#confirmar-por-reprodução)), que você acompanha como qualquer outra. No terminal: `jgates semantic run --method confirm-by-reproduction --from <sem_...> [--finding C1]`.

Quando termina, o resultado anterior mostra cada achado tentado: **confirmado por execução**, com um link para a execução da reprodução, o teste e a saída (segredos mascarados), ou **reprodução tentada** com o motivo, ainda `needs-validation`. Uma reprodução que falha nunca rejeita um achado nem reduz a sua gravidade; a execução anterior não é reescrita. A ação fica desabilitada, com o motivo, para um achado cujo arquivo nenhum executor de testes aceito (pytest, `node:test`) roda, e para todos os achados quando não há motor de contêineres pronto ou as dependências do projeto não estão preparadas (a tela então oferece **Preparar dependências**).

## Comparar duas revisões

Depois de um reparo, compare a nova revisão com uma anterior do mesmo projeto: em **Revisar com IA > Histórico**, pressione **Comparar com uma revisão anterior** na linha da revisão posterior e depois **Usar como revisão anterior** na linha da anterior. Pelo terminal: `jgates semantic compare <anterior> <posterior>` (um ID `sem_`, `run:<ID>` ou `selection:<ID>`; `--json` para a comparação inteira), ou `GET /api/semantic/compare?earlier=<tipo>:<id>&later=<tipo>:<id>`; `jgates semantic report <posterior> --compare <anterior>` acrescenta a comparação ao relatório e à cópia para o agente. Nenhuma das revisões guardadas é alterada, e a comparação de Qualidade do histórico é outra coisa.

A comparação mostra as duas revisões lado a lado (execuções, revisão de código e alterações locais, base, métodos, escopo, configurações, cobertura) e diz se elas podem ser comparadas. Cada achado anterior recebe um resultado com o motivo: **Correção verificada** só quando a revisão posterior executou o método que o encontrou, o escopo cobre o local, o arquivo mudou, e um teste da própria asserção do achado que o reproduziu antes passa agora, ou a revisão posterior o rejeitou citando evidências que leu. Um controle que passa nunca basta. A mesma rejeição em código que não mudou é **Retirado**: nada foi corrigido. Um achado ainda apontado fica **Ainda presente** (ou **Melhorou em parte**, com severidade menor). Um método ausente, uma execução que não terminou, um local fora do escopo, alterações desconhecidas, nenhuma correspondência ou uma correspondência ambígua dão **Reavaliação insuficiente**. Cada achado novo é **Introduzido pelo reparo** (em linhas que o reparo mudou, num arquivo que a revisão anterior examinou), **Problema antigo encontrado agora** (em linhas que não mudaram) ou **Novo, origem desconhecida**. Os achados são casados pela chave de correspondência e depois por categoria, garantia e caminho, seguindo renomeações, cada um uma vez só; um empate é listado à parte, nunca adivinhado.

## Revisar uma série de mudanças

Quando uma mudança parte de outra (base → A → B → C), revise-as como uma série: em **Revisar com IA > Nova revisão**, escolha **Incremental**, informe a base e liste as referências em ordem em **Série de mudanças**, uma por linha. Pelo terminal: `jgates semantic run --base main --series feature-a --series feature-b --series feature-c` (`--series` se repete, em ordem). Cada referência é resolvida para o seu commit uma única vez, antes de qualquer execução, e a fila, cada revisão e o pedido salvo dela registram esses commits; assim, um branch que avance depois, ou uma nova execução, revisa os mesmos commits. Uma série revisa apenas trabalho commitado: mudanças não commitadas ficam de fora, e a prévia avisa. Nada troca de branch, busca do remoto ou mexe no índice ou nos arquivos de trabalho.

Uma série de n referências roda n passos (cada mudança contra a anterior) e, com mais de uma referência, a série inteira contra a base; uma referência é uma comparação. Cada comparação é uma revisão própria de cada método escolhido, numa fila; por isso, mesmo um único método forma uma fila quando há mais de uma comparação. Cada revisão recebe o orçamento de uma revisão dividido pelo número de comparações (arredondado para baixo, no mínimo uma chamada); a prévia mostra cada comparação com os seus commits, a parte de cada revisão e o total. Uma referência que não nomeia nenhum commit, uma referência repetida (pelo nome ou pelo commit) ou uma referência que não contém a anterior é recusada antes de qualquer execução; para um histórico divergente, compare com uma base e um alvo explícitos. Cancelar a fila deixa as comparações que não começaram como não executadas.

A fila mostra uma linha por comparação, com a revisão de cada método dentro dela. Uma comparação só aparece como concluída quando todas as suas revisões cujo método se aplica terminaram; uma com revisão cancelada, incompleta ou não executada mantém esse estado. O relatório final lista as comparações com o seu estado e quantas das suas revisões terminaram, e os seis cards de fase contam comparações; assim, com uma comparação cancelada, nenhum card aparece como concluído. Um problema visto em várias comparações é listado e contado uma vez (as ocorrências são ligadas pela chave de correspondência), e o card dele diz o que a série observou: **visto primeiro em** uma comparação, **visto só na série inteira** ou **não visto na ponta**. São observações, não causas: uma revisão que não terminou, ou que olhou para outro lugar, dá a mesma observação; por isso, cada uma aparece com o estado da comparação em que se apoia, e a atribuição do achado, quando existe, fica ao lado. O relatório do terminal, a exportação em Markdown e a cópia para um agente de código dizem o mesmo.

## Retomar uma revisão que parou

Uma revisão roda em etapas. Quando ela para antes da última (um limite de tempo, um erro do provedor, um cancelamento, uma queda da máquina), as etapas concluídas não se perdem: o resultado oferece **Retomar de onde parou**, e o terminal tem a mesma ação.

```bash
jgates semantic run --resume <run-id>
```

Uma revisão retomada é uma execução nova, ligada à que ela continua. A execução anterior nunca é alterada. As etapas concluídas valem na execução nova, marcadas como vindas da anterior, e só as etapas seguintes rodam. A etapa que foi interrompida começa de novo do início. A execução nova usa as mesmas escolhas (método, escopo, rigor, evidência do Quality) e um orçamento próprio; o resultado mostra as chamadas ao modelo das duas execuções e o total.

O JGates se recusa a retomar, e não envia nada, quando o método, o provedor, o modelo, o esforço de raciocínio, o rigor ou os arquivos do escopo mudaram desde a execução anterior: as etapas dela tratavam de outra coisa. O resultado então diz o que mudou, e o caminho é uma nova revisão. Uma execução gravada antes deste recurso, ou que parou antes de concluir alguma etapa, não tem de onde retomar.

Uma etapa feita por um comando de agente (Codex, Claude Code, Antigravity CLI ou OpenCode) é uma sessão em que o agente dá vários passos, então o limite de tempo dela é o `timeoutSeconds` para cada passo que a etapa pode dar, dentro do tempo que resta no orçamento. Quando uma etapa é interrompida nesse limite, o resultado diz o agente, a etapa, o tempo que ela rodou, o limite e onde está o log do agente.

O Codex lê os arquivos rodando comandos dentro do sandbox dele. Quando ele não consegue rodar nenhum numa etapa, porque cada comando ficou esperando a aprovação de uma pessoa, que uma revisão não pode dar, a revisão para nessa etapa e o resultado diz isso, com o log do agente: acontece quando o sandbox do Codex não está ativo no computador. Um comando isolado que o Codex teve recusado enquanto os outros rodaram (uma tentativa de rodar os testes do projeto, por exemplo) não para a revisão; a etapa mantém a resposta e o registro dela anota o comando.

Durante uma revisão o agente roda sem os seus hooks: o Codex com o recurso de hooks desligado, o Claude Code com todos os hooks desativados, o Antigravity CLI com uma pasta pessoal só dele, onde ele não encontra nenhum dos seus, e o OpenCode com uma pasta de configuração só dele, onde ele não encontra nenhum dos seus plugins. Uma revisão é uma sessão restrita, somente leitura, e os hooks rodariam fora dela.

Ele também roda sem as suas instruções e sem as do projeto revisado: o Claude Code começa no modo seguro (`--safe-mode`: sem `CLAUDE.md`, skills, plugins e servidores MCP, seus ou do projeto; login, modelo, as ferramentas que o JGates libera e as permissões funcionam como sempre), e o Codex com a pasta do Codex do JGates (sem o seu `AGENTS.md`, e com `project_doc_max_bytes = 0` para o do projeto). Sem isso, um agente seguia as suas regras pessoais numa revisão, por exemplo lendo arquivos fora da pasta da revisão. O Antigravity CLI não tem opção para nenhuma das duas coisas, então ele recebe uma pasta pessoal só dele (sem as suas regras, skills, hooks, plugins e servidores MCP) e o `AGENTS.md`, o `GEMINI.md` e a pasta `.agents/` da raiz do projeto ficam fora da cópia que ele lê: eles ficam retidos para este agente, e o resultado lista cada um com o motivo (veja [Antigravity CLI](#antigravity-cli)). O OpenCode também não tem opção para nenhuma das duas coisas: ele recebe uma pasta de configuração só dele (sem as suas instruções, agentes, comandos, skills, plugins e servidores MCP) e as opções que o impedem de carregar o `AGENTS.md`, o `opencode.json` e a pasta `.opencode/` do projeto e qualquer `CLAUDE.md`, então esses arquivos ficam na cópia como arquivos a revisar; só um `AGENTS.md` dentro de uma subpasta fica de fora: ele fica retido para este agente, e o resultado o lista com o motivo (veja [OpenCode](#opencode)).

## Limites

- O smoke com um provider de API real ainda não foi feito; os agentes de linha de comando são conferidos com revisões reais, e os testes automáticos usam um provider falso e não gastam tokens. Veja [limitações](limitations.pt-BR.md).
- O custo é seu: o orçamento de uma revisão limita as chamadas e os tokens dela, e `costPerCall`, quando informado, faz o resultado trazer o custo total (chamadas vezes o valor).
- `SEMANTIC_DISABLED`: a revisão por IA está desligada no `jgates.yml`; ligue-a em Ferramentas (ou envie `"enable": true` ao salvar o provedor).
- `SEMANTIC_CREDENTIAL_MISSING`: o provedor precisa da sua chave de API; defina-a em Provedores e chaves ou no ambiente.
- `METHOD_NO_SUBJECT_IN_FOCUS`: nenhum dos assuntos selecionados está no foco do método, então o método não se aplica a este escopo.
- `REUSE_SUBJECT_CHANGED`: um assunto mudou em relação à base de comparação, então uma revisão anterior dele não é reaproveitada e ele é examinado de novo.

## Usar com um agente

O contexto para agente e o ciclo de correção estão em [agentes](agents.pt-BR.md). A revisão por IA é complementar a eles, não substitui o gate determinístico.

## Executar e compartilhar a revisão

A prévia usa as escolhas atuais sem gravá-las como padrões. Informe um modelo não vazio ou restaure os padrões. Uma nova consulta ao catálogo prevalece sobre respostas antigas. Um gateway nomeado precisa da credencial configurada. Se as revisões estiverem desligadas, a etapa do provedor pede ativação explícita. Um plano desatualizado pode recusar o início e mostrar o bloqueio na prévia atualizada.

As solicitações ao provedor recebem o tempo restante e o sinal de cancelamento. O orçamento confere os tokens restantes antes da chamada. Um excesso informado pela CLI do agente deixa a revisão incompleta. A telemetria separa os turnos do provedor e as chamadas de processo do agente e indica quando a CLI desconhece a contagem de turnos. Uma revisão incompleta já encerrada pode ser copiada ou baixada como Markdown ou JSON, mesmo com zero achados.
