# JGates: segurança

O JGates lê e executa ferramentas sobre código que pode não ser confiável, e tem uma interface local. Esta página diz o que ele protege, como, e o que **não** promete. Os limites que ainda existem estão em [limitações](limitations.pt-BR.md).

## Repositório não confiável

- Descobrir e editar a configuração **não executa código** do projeto. Ler um `eslint.config.js` é só parsear o texto.
- O plano mostra, antes de qualquer execução, quais etapas executam código do projeto (testes, ESLint, Vitest, pytest). Uma etapa assim nunca vem do cache.
- Toda verificação roda num contêiner da imagem de ferramentas do JGates, nunca na sua máquina, e um passo que rodaria fora do contêiner é recusado (`HOST_EXECUTION_REFUSED`). O projeto é copiado para um volume próprio e nunca é escrito; a única pasta da sua máquina que um passo enxerga é a pasta de saída da execução, montada em `/output`.
- Um contêiner de passo tem sistema de arquivos raiz somente leitura e um `/tmp` pequeno, `--cap-drop ALL`, `no-new-privileges`, limite de processos, de memória (4 GB por padrão) e de CPUs (2), a rede desligada a menos que o item do plano a declare, um usuário sem privilégio (`10001:10001`, ou o seu próprio usuário e grupo no Linux) e só as variáveis de ambiente que ele declara. O JGates recusa `--privileged` e o `docker.sock`.
- Um contêiner não é um sandbox perfeito: compartilha o kernel do seu motor. Isolamento forte contra o autor do código só existe na política externa e no [modo governado](#modo-governado).
- A imagem de ferramentas é fixada por digest no registro da versão e o motor nunca baixa nada durante uma execução (`--pull never`); uma imagem de outra versão é recusada (`IMAGE_VERSION_MISMATCH`).

## Git no seu repositório

Um repositório pode nomear programas que o git inicia sozinho, também em comandos que só leem: um monitor de arquivos (`core.fsmonitor`), um diff externo, conversões de texto e drivers de diff, filtros de conteúdo (clean, smudge, process), drivers de merge, hooks, um transporte (`core.sshCommand`, um upload pack, a busca preguiçosa de um clone parcial) e um paginador. O JGates só inicia o git no seu repositório por um único auxiliar protegido, que impede todos eles de rodar:

- Toda chamada leva, na configuração por ambiente do git e nunca no repositório, valores que vencem os do repositório: monitor de arquivos desligado, caminho de hooks apontando para o dispositivo nulo, nenhum diff externo, nenhum transporte permitido (`protocol.allow=never`), nenhum paginador. Também define nenhum paginador, nenhum prompt de terminal, nenhum lock opcional, nenhuma busca preguiçosa (`GIT_NO_LAZY_FETCH=1`) e nenhum protocolo permitido, e remove variáveis herdadas que iniciariam um programa ou esconderiam a configuração (`GIT_CONFIG`, todo `GIT_CONFIG_*` exceto as três abaixo, `GIT_EXTERNAL_DIFF`, `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `GIT_ATTR_SOURCE`).
- `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM` e `GIT_CONFIG_NOSYSTEM` são mantidas: elas só escolhem qual arquivo o git lê como a sua configuração ou a do sistema, então um `safe.directory` que você ou o seu CI guardam num arquivo assim continua valendo. O auxiliar lê a lista dele com as mesmas variáveis, então cada driver que esse arquivo nomeia é sobreposto como os do repositório.
- `diff`, `show` e `log` sempre rodam com `--no-ext-diff --no-textconv --no-color`.
- `status`, `diff`, `diff-files` e `diff-index` sempre rodam com `--ignore-submodules=dirty`: sem isso o git iniciaria outro git dentro de cada submódulo para ver se a árvore de trabalho dele mudou, e esse git lê as configurações do próprio submódulo, cujos drivers o helper nunca leu. Um submódulo cujo commit registrado mudou continua aparecendo; mudanças dentro da árvore de trabalho de um submódulo, não.
- Antes de cada comando, o auxiliar lê as configurações do repositório (`git config --list`, incluindo os includes e a configuração de um worktree vinculado) e sobrepõe cada filtro de conteúdo, driver de diff e driver de merge que elas nomeiam com um comando vazio, que o git não executa. A lista é lida de novo quando um arquivo de configuração informado pelo git muda de tamanho ou de horário. Quando essa leitura falha ou vem cortada, o comando é recusado (`GIT_GUARD_UNREADABLE`); ele nunca roda com uma lista vazia.
- Um repositório cujo `core.worktree` aponta para outro diretório é recusado (`GIT_FOREIGN_WORKTREE`), com a configuração no motivo.
- Não existe configuração que desligue a proteção, e o código do JGates não consegue definir uma chave protegida com o seu próprio `-c` (`GIT_GUARD_OVERRIDE`).
- Um git anterior ao 2.45 não tem o que a proteção usa (configuração pelo ambiente, a opção que impede a busca preguiçosa) e é recusado (`GIT_TOO_OLD`).
- Os filtros de conteúdo ficam desligados, então o snapshot de um commit tem o ponteiro do Git LFS no lugar de um arquivo guardado pelo LFS.
- Um repositório recusado (`GIT_FOREIGN_WORKTREE`, `GIT_TOO_OLD`, `GIT_GUARD_UNREADABLE`) é um bloqueio com o motivo e o próximo passo, no seu idioma: na tela inicial do painel, num plano de Qualidade que compara revisões, no escopo de uma revisão por IA e na linha de aprovação de uma execução, que então vale para o conteúdo da pasta, não para um commit. A validação de qualidade legada para com o mesmo código e o mesmo texto (código de saída 3).

A proteção cobre um repositório recebido já com configurações hostis. Ela não cobre um processo que reescreve essas configurações enquanto o JGates roda: esse processo já tem os seus direitos. Também não cobre programas que uma ferramenta roda dentro de um contêiner do JGates na cópia sincronizada do projeto: esses são limitados pelo contêiner, não por esta proteção.

Todo lugar em que o JGates inicia o git, e como:

| Onde | Comando | Lê ou escreve | Caminho |
|---|---|---|---|
| Fatos do workspace, seletores de branch e de commit, snapshots, escopos, visões de arquivos da revisão, fixture de regressões, revisão diferencial, sincronização do volume de código | `rev-parse`, `symbolic-ref`, `status`, `ls-files`, `ls-tree`, `cat-file`, `check-ignore`, `rev-list`, `diff`, `log`, `read-tree`, `checkout-index` | lê (um snapshot escreve só o seu índice privado na pasta de dados) | o auxiliar protegido |
| `jgates hooks install` / `uninstall` | `rev-parse`; o seu `core.hooksPath` lido sem o valor da própria proteção | lê | o auxiliar protegido |
| `jgates update`, num clone do JGates | `rev-parse HEAD`, `status` na pasta do JGates | lê | o auxiliar protegido |
| `jgates pii fix --staged` e o seu `--undo` | `check-attr filter`, depois `add` dos arquivos que ele mudou | escreve no índice | o auxiliar protegido |
| `jgates update` | `ls-remote` do repositório do JGates | lê a rede | exceção nomeada: iniciado na pasta de dados do JGates, nunca no seu repositório, sem nenhuma variável `GIT_*` herdada e sem prompt de terminal |
| Tela de pré-requisitos, a seu pedido | `config --global --add safe.directory <pasta>` | escreve a sua própria configuração do git | exceção nomeada: muda só o que você pediu |

Um teste lê o código-fonte e falha quando um processo do git é iniciado em qualquer outro lugar.

O `pii fix --staged`, ao aplicar e ao desfazer, não coloca no índice um arquivo cujos atributos nomeiam um filtro de conteúdo (`filter=...` no `.gitattributes`): colocá-lo com os filtros desligados guardaria bytes diferentes dos que o arquivo tem, e com eles ligados rodaria o programa do repositório. A correção lista cada arquivo assim e termina com código de saída 1, porque os bytes anteriores continuam no índice: o `pii check --staged` continua falhando até você conferir o arquivo e fazer o stage você mesmo.

As visões de arquivos da revisão e o fixture de regressões leem seu workspace por uma única leitura segura, que nunca segue um link e nunca sai do workspace. Um link simbólico, uma junção do Windows ou outro ponto de nova análise (reparse point) nunca é lido, aponte ele para dentro ou para fora do workspace: uma visão o lista com o texto do seu alvo, e um commit lista do mesmo jeito um link (modo `120000`) e um submódulo (modo `160000`), sem ler nenhum dos dois. O fixture nunca copia um link. Quando o Git falta, recusa ou falha em um repositório, o fixture é recusado com o motivo; ele não percorre mais a pasta inteira, o que copiaria arquivos ignorados para a árvore de um teste. Um caminho que muda entre a verificação e a leitura fica fora do que isto cobre.

## Caches compartilhados e scripts de instalação

- **Os scripts de instalação rodam, no contêiner.** Para rodar testes e builds o JGates instala as dependências do projeto num volume, e os scripts de instalação dos pacotes (`postinstall` do npm, backends de build do Python) rodam nesse passo, com a rede ligada, isolados da sua máquina e do seu projeto. A revisão mostra esse efeito, e a capacidade de supply chain continua apontando scripts de instalação como achados.
- **Os caches são compartilhados.** Os caches de pacotes (`jgates-cache`) e as versões de linguagens (`jgates-toolchains`) são compartilhados por todos os projetos da máquina, então um pacote buscado para um projeto pode ser reaproveitado por outro. A integridade vem dos lockfiles. Depois de validar um repositório em que você não confia, `jgates clean --caches` remove os caches (veja [armazenamento e limpeza](storage.pt-BR.md)).
- **Tokens de registro.** Um token de registro privado chega só ao contêiner de instalação, pela entrada padrão, e é mascarado nos logs, mas os scripts de instalação desse componente rodam no mesmo contêiner e podem lê-lo. Use um token com escopo de somente leitura.
- **O modo governado** instala só com lockfiles congelados.

## Serviços do projeto

Os serviços de compose do projeto rodam no seu motor como qualquer pilha de compose, e o JGates não acrescenta privilégio. A revisão lista as configurações que alcançam a sua máquina (bind mounts, `privileged`, rede ou PID do computador, dispositivos, `cap_add`) antes da primeira execução, as pastas do projeto são montadas somente leitura a menos que você autorize com `writableBinds`, e o modo governado recusa tudo isso a menos que a política permita. Veja [serviços](services.pt-BR.md).

## Servidor e interface locais

`jgates ui` sobe um servidor só no loopback (`127.0.0.1`). Ele valida em cada pedido:

- o cabeçalho `Host` (421 se não for o esperado), a origem e `Sec-Fetch-Site` (403);
- a sessão, por um cookie `HttpOnly` e `SameSite=Strict`, obtida com um link de uso único dentro de um arquivo do launcher (`0600`); o segredo nunca é impresso no terminal;
- o token anti-CSRF no cabeçalho `X-JGates-CSRF` em toda mutação (403);
- o tipo, o tamanho e o esquema JSON do corpo (415, 413, 400).

A política de conteúdo (`script-src 'self'`, `style-src 'self'`) proíbe script e estilo embutidos. A interface nunca renderiza HTML vindo de relatório ou de log: o conteúdo é escapado.

A interface não recebe caminhos livres. Cada arquivo editável tem um id de vínculo, resolvido no servidor para um caminho canônico; um vínculo fora do workspace, um symlink que escapa dele e uma raiz externa não declarada são recusados, e a gravação confere a revisão (409 `REVISION_CONFLICT` se o arquivo mudou).

## Segredos e dados pessoais

- Segredos nunca entram na configuração. O semantic gate recebe só o **nome** da variável de ambiente (`apiKeyEnv`); o valor vem do ambiente ou do [cofre do usuário](#o-cofre-de-chaves-do-usuário).
- Os achados de segredo e de PII não trazem o valor bruto: ele é mascarado no adaptador, no `result.json`, no SARIF e no contexto para agente.
- O que uma revisão por IA lê é mascarado antes de sair da máquina: segredos e arquivos de segredo sempre; as entidades de PII e os padrões como o projeto configura (`extensions.semantic-gate.masking`). Veja [o semantic gate](semantic-gate.pt-BR.md#o-que-o-provider-recebe).
- **Dados pessoais** configura a detecção em `.jgates/pii.yml` para `jgates pii check`, `jgates pii fix` e o hook. Configure o mascaramento do que o modelo recebe em `extensions.semantic-gate.masking`. As ferramentas externas definidas em `.jgates/pii.yml` servem ao `jgates pii check` e ao `jgates pii fix`; uma revisão por IA não pode usá-las.
- A [pasta de dados](data-folder.pt-BR.md) tem permissão só do usuário (`0700` nas pastas, `0600` nos arquivos em sistemas POSIX). Não existe uma cópia de depuração com segredos.
- A configuração é lida com limites: 1 MiB, 64 níveis, 50 aliases, YAML sem tags executáveis e sem interpolação de comandos.

## O cofre de chaves do usuário

As chaves de API gravadas pela tela **Revisar com IA > Provedores e chaves** do `jgates ui` ou pelo `jgates secrets set` ficam num único arquivo do usuário, **fora de qualquer projeto** e fora da [pasta de dados](data-folder.pt-BR.md): `secrets.json` na pasta de configuração do semantic-gate (`SEMANTIC_GATE_HOME`, senão `%APPDATA%\semantic-gate` no Windows, senão `$XDG_CONFIG_HOME/semantic-gate`, por padrão `~/.config/semantic-gate`). A pasta tem permissão `0700` e o arquivo `0600` em sistemas POSIX; a gravação é atômica (um arquivo temporário renomeado por cima).

- Nada dessas chaves vai para o projeto, para resultados, logs, cache, rascunhos, histórico ou desfazer.
- A variável de ambiente vence o cofre, e a listagem diz de onde vem cada valor. O `jgates ci` nunca lê nem grava o cofre: no CI, só o ambiente conta.
- O valor só entra no ambiente do processo que declara o nome (o provider pelo `apiKeyEnv` ou pelo nome padrão; uma ferramenta de PII pelo `passEnv`).
- Nenhuma saída devolve o valor, nem parte dele: as listagens mostram nome, estado, origem e data.
- Pela tela, o valor é digitado num campo de senha sem autocompletar, que volta vazio depois de salvar, e não fica na página nem no armazenamento do navegador; uma chave guardada aparece como `********` com a data. O servidor local não registra o corpo dessas requisições e nenhuma resposta repete o valor. A gravação pede a sessão, a origem e o token CSRF como as outras rotas, e fica bloqueada no modo governado (`JGATES_POLICY_DIR`) e ao editar a política de CI (`jgates ui --policy <folder>`).
- Um arquivo `0600` **não é** um cofre do sistema operacional: qualquer programa que roda com o seu usuário consegue lê-lo, e ele vai junto num backup da pasta pessoal. Numa máquina compartilhada ou sem disco cifrado, prefira a variável de ambiente vinda de um gerenciador de segredos. O uso do Keychain, do Credential Manager e do libsecret está no backlog.

## Dados pessoais nos arquivos do projeto

Para que um dado pessoal (CPF, CNPJ, cartão, telefone, ou o que uma ferramenta sua reconhece) não suba para o git, o JGates verifica e corrige os arquivos do projeto, sempre por um comando explícito. O `jgates run` continua sem mexer no projeto.

```bash
jgates pii check
jgates pii check --staged
jgates pii fix --dry-run --diff <path>
jgates pii fix --yes <path>
jgates pii fix --undo <fixId>
```

- **Escopo.** Sem opção, o que vai entrar no próximo commit: os arquivos alterados e os não rastreados. `--staged` cobre só o que está no índice, `--changed` só os rastreados alterados, `--all` todo o projeto (fora os ignorados pelo Git), e caminhos cobrem os arquivos indicados (uma pasta cobre o que está nela). Arquivos binários e maiores que 8 MiB ficam de fora, listados.
- **`jgates pii check`** detecta com o detector interno (as entidades ligadas no `pii.yml`) e com as ferramentas de `fix.tools` no modo `check`, sobre uma cópia temporária, sem mudar nada. Sai 0 sem achado, 1 com achado e 2 se um detector não terminou, com os arquivos e a contagem por rótulo. O valor encontrado nunca aparece na saída, no JSON (`--json`) nem em log. Com `--staged`, lê o conteúdo do índice, que é o que vai para o commit.
- **`jgates pii fix`** corrige só por uma ferramenta indicada em `fix.tools`: o detector interno só detecta. Sem ferramenta configurada, o comando explica isso, sai com 3 e não muda nada. Com ferramenta:
  1. copia os arquivos do escopo para uma pasta temporária dentro da [pasta de dados](data-folder.pt-BR.md) e roda nela as ferramentas, em ordem, no modo `fix`, com o [protocolo das ferramentas externas de PII](semantic-gate.pt-BR.md#ferramentas-externas-de-pii);
  2. mostra os arquivos que mudariam e a contagem por rótulo; `--diff` mostra o diff no terminal (nunca gravado em log ou resultado) e `--dry-run` para aí;
  3. pergunta (ou aceita `--yes`) e aplica arquivo por arquivo, por escrita atômica, só se o arquivo do projeto ainda tem os bytes da cópia; um arquivo que mudou nesse meio tempo é pulado e listado;
  4. guarda os originais para `jgates pii fix --undo [<fixId>]`, que restaura byte a byte (um arquivo mudado depois da correção não é sobrescrito).
- **Nada é aplicado** se uma ferramenta falha, estoura o tempo, não devolve o status, devolve um status inválido ou inconsistente, mexe num arquivo fora da lista, cria, apaga ou troca um arquivo por link, ou muda um arquivo do projeto fora da cópia enquanto roda. O comando sai com 2 e diz o motivo.
- **Códigos de saída do `pii fix`.** 0 quando tudo foi aplicado ou não havia o que corrigir; 1 quando sobra algo (uma prévia com `--dry-run`, uma mudança não confirmada, um arquivo pulado ou recusado); 2 quando uma ferramenta falhou e nada foi aplicado; 3 para uso ou configuração (inclusive sem `fix.tools`). Sem `--yes` e sem terminal (um script, um agente) nada é aplicado: o comando mostra o resumo e sai com 1.
- **`--staged`** recusa, e lista, um arquivo com parte das mudanças fora do índice: não dá para corrigir só a parte do índice sem risco. Os arquivos corrigidos voltam ao índice (`git add` só deles), e o `--undo` desse fix devolve ao índice o conteúdo anterior.
- **Os originais contêm o dado pessoal.** Ficam em `workspaces/<id>/pii-fix/<fixId>/`, com permissão só do usuário, por 7 dias (`fix.backupRetentionDays`); depois disso o `jgates gc --yes` os apaga, e o próximo `jgates pii fix` do mesmo projeto também.
- **O histórico do git não é limpo.** Corrigir o arquivo não tira do histórico um valor que já foi commitado: ele continua nos commits anteriores e em qualquer clone. Para reescrever o histórico, use o [`git filter-repo`](https://github.com/newren/git-filter-repo) e trate o dado como exposto.

```yaml
# .jgates/pii.yml
schemaVersion: 1
tools:
  corp-dlp:
    command: node
    args: ["{configDir}/tools/corp-dlp-adapter.mjs"]
    timeoutSeconds: 60
fix:
  tools: [corp-dlp]        # em ordem; vazio: pii fix não muda nada
  includes: ["**"]
  excludes: ["vendor/**"]  # valem para pii check e pii fix
  backupRetentionDays: 7
```

## Gancho do Git antes do commit

Opcional: um gancho `pre-commit` (`<hook>` é `pre-commit`) que barra (ou corrige) um commit com dados pessoais nos arquivos do stage. Fica desligado até você instalar.

```bash
jgates hooks install <hook>
jgates hooks uninstall <hook>
```

- **`hook.mode`** no `.jgates/pii.yml` decide o que o gancho faz, lido quando você roda `install`: `block` (o padrão) roda `jgates pii check --staged` e barra o commit com a lista e a dica `jgates pii fix --staged`; `fix` roda `jgates pii fix --staged --yes`, devolve os arquivos corrigidos ao índice e deixa o commit seguir; `off` não grava gancho. No modo `fix` sem ferramenta de correção (`fix.tools`), o gancho avisa e cai no comportamento do `block`: dado pessoal nunca passa em silêncio.
- **Nunca substitui o seu.** Com um gancho `pre-commit` que o jgates não gravou, ou com `core.hooksPath` definido, o `install` não muda nada e mostra a linha para você acrescentar ao seu gancho.
- **A marca.** O gancho tem a linha `# jgates-hook: pre-commit`; o `uninstall` tira só um gancho com essa marca.
- **Qual jgates roda.** O gancho guarda o caminho absoluto do node e do arquivo do CLI que rodou o `install` (sem procurar no `PATH`), então roda o mesmo jgates que o instalou. Se esse arquivo sumir, o gancho barra o commit e manda rodar `install` de novo ou `uninstall`. Mudou ou atualizou o jgates de lugar: rode `install` de novo.
- **Windows.** O gancho é um script `sh`, que o Git para Windows roda no Git Bash; os caminhos são gravados com barras normais.
- `git commit --no-verify` pula o gancho, como em qualquer gancho do Git.

## Configuração de agentes e arquivos de ambiente

Os agentes de código agem conforme o que o projeto diz a eles: quais servidores MCP sobem, quais comandos rodam sem perguntar, quais hooks disparam, quais skills e instruções eles leem. Os arquivos de ambiente do projeto alimentam os builds. Duas verificações do JGates leem esses arquivos: `agent-config` (capacidade **Configuração de agentes**, categoria segurança) e `env-files` (capacidade **Segredos**). As duas estão no template base e ligadas em todo perfil, rodam dentro do processo do JGates (sem contêiner, sem rede, sem código do projeto) e só leem.

**O que é lido.** Só o projeto, nunca a sua própria configuração de agentes na sua pasta pessoal. A varredura pula pastas de controle de versão, `node_modules`, `vendor`, `dist`, `build`, `target`, `obj`, ambientes virtuais, caches de ferramentas, saída de build de frameworks (`.next`, `.nuxt`, `.svelte-kit`, `.output`, `coverage`), `.jgates` e o `workspace.exclude` do projeto (o agent-config ainda entra numa dessas pastas dentro de uma árvore de agente, por exemplo `.claude/skills/build/`; o env-files também pula bundles minificados como `*.min.js`), entra nas outras pastas com ponto e não segue links simbólicos.

- `agent-config`: listas de servidores MCP (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.gemini/settings.json`, `opencode.json` e afins), as configurações do Claude Code (`.claude/settings*.json`), do Codex (`.codex/config.toml`) e do Zed (`.zed/settings.json`), skills (`SKILL.md`, `.claude/skills/`, `.agents/skills/`) e arquivos de instruções, comandos e hooks (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.cursorrules`, `.github/instructions/`, `.claude/commands/`, `.claude/hooks/`, `.cursor/rules/`, `.kiro/steering/` e afins) de Claude Code, Codex, Cursor, VS Code e GitHub, Gemini CLI, OpenCode, Windsurf, Cline, Roo Code, Kiro e Zed. A configuração `instructionFiles` acrescenta padrões de caminho dos seus próprios arquivos de instruções.
- `env-files`: arquivos de ambiente (`.env`, `.env.*`, `*.env`, `.envrc`), os modelos deles (`.env.example`, `.sample`, `.template`, `.dist`), o `.gitignore` da raiz e o código de front-end que lê variáveis públicas. A configuração `publicPrefixes` acrescenta prefixos de build a `NEXT_PUBLIC_`, `VITE_`, `EXPO_PUBLIC_` e os outros padrões.

**As regras.** Achados de severidade alta e média bloqueiam, como nas outras ferramentas de segurança; um achado em **Para revisar** não bloqueia.

| Verificação | Regra | Severidade | Encontra |
| --- | --- | --- | --- |
| `agent-config` | `bypass-permissions` | alta | Um agente configurado para executar toda ação sem perguntar. |
| `agent-config` | `mcp-auto-approve` | alta | O Claude Code configurado para subir todo servidor MCP do projeto sem perguntar. |
| `agent-config` | `remote-script` | alta | Um script baixado e passado direto para um shell ou interpretador. |
| `agent-config` | `prompt-injection` | Para revisar | Texto de instrução que manda o agente ignorar as próprias regras ou esconder ações. |
| `agent-config` | `sensitive-file-access` | alta | Instruções do agente que leem arquivos de credenciais (chaves SSH, credenciais de nuvem, cofres de senhas). |
| `agent-config` | `hidden-unicode` | alta | Caracteres invisíveis ou de direção de texto num arquivo de agente. |
| `agent-config` | `unrestricted-shell` | alta | Permissões do Claude Code que pré-aprovam qualquer comando de shell. |
| `agent-config` | `mcp-unpinned` | média | Um servidor MCP iniciado de um pacote ou imagem sem versão exata. |
| `agent-config` | `mcp-plaintext-secret` | alta | Uma credencial de servidor MCP escrita em texto puro em vez de uma referência a variável. |
| `agent-config` | `mcp-insecure-url` | alta | Um servidor MCP remoto acessado por `http://` ou `ws://`. |
| `env-files` | `public-env-secret` | alta | Uma variável cujo nome diz que é um segredo atrás de um prefixo público de build. |
| `env-files` | `env-example-value` | alta | Um arquivo de ambiente de exemplo com o que parece um valor de segredo real. |
| `env-files` | `env-file` | alta | Um arquivo de ambiente com valor de segredo que o Git rastreia ou não ignora. |
| `env-files` | `not-ignored` | média | Um projeto com arquivos de ambiente cujo `.gitignore` da raiz não ignora `.env`. |

O `env-files` julga nomes e contexto, nunca o formato de uma chave: isso é com os scanners de segredos (Gitleaks). Nenhum achado, log, resultado, exportação ou resumo para o agente traz o valor de um segredo: o achado nomeia a variável ou a chave, e a evidência vem mascarada.

**Desligar uma regra.** Em **Projeto > Regras e configuração**, o editor de perfil lista as regras de cada verificação sob a ferramenta; desligar uma grava o seletor em `.jgates/profiles.yml`. A página da ferramenta mostra as regras e leva até lá. Em YAML:

```yaml
checks:
  rule:agent-config/hidden-unicode: { enabled: false }
  tool:env-files: { enabled: false }   # a verificação inteira
```

`--skip rule:agent-config/hidden-unicode` desliga uma regra só naquele run (o run fica `reduced` quando o perfil a exige).

**Fazer o prompt-injection bloquear.** Os achados dele são achados Revisar, porque esse texto muitas vezes é um aviso contra injeção. Uma política pode elevá-los a bloqueantes em `.jgates/policy.yml` (ou no formulário dele na tela **Política**, `#/policy`):

```yaml
rules:
  rule:agent-config/agent-config.prompt-injection:
    severity: error
```

Na política, a parte da regra na chave é o id completo da regra do achado (`agent-config.prompt-injection`), enquanto os perfis e o `--skip` usam o nome curto (`rule:agent-config/prompt-injection`). O `security.block-from` não alcança esses achados: ele vale para a categoria `security`, e essas verificações relatam as categorias `agent-config` e `secrets`; use uma chave `rule:`, `tool:` ou `category:`.

**Dispensar uma ocorrência.** **Dispensar** no achado (ou **Marcar como revisado** num achado Revisar, ou `jgates waivers add`) grava uma dispensa por ocorrência, com motivo e data final, em `.jgates/waivers.json`. A ocorrência é identificada pela ferramenta, pela regra, pelo arquivo e pelo que a regra encontrou, nunca por um valor, e continua dispensada quando linhas sem relação mudam de lugar. O CI governado aplica só as dispensas da política fixada.

**Limites** (ADR-0033). Essas verificações leem arquivos que qualquer pessoa pode ter escrito, então limitam o próprio trabalho: um arquivo é lido até 2 MiB, uma linha até 64 KiB, JSON, JSONC e TOML até 64 níveis de aninhamento, e a verificação inteira tem um orçamento de 10 segundos. Um arquivo acima de um limite, uma configuração que não é interpretada ou arquivos não alcançados no orçamento não são achados e nunca passam em silêncio: são nomeados com o motivo, e a etapa fica incompleta (uma verificação exigida deixa então o run incompleto). Toda expressão regular que essas verificações rodam sobre o texto do projeto está declarada no código delas, escrita para o motor com retrocesso do JavaScript e provada segura por uma análise de autômatos na suíte de testes; uma regra que precisa de mais de uma linha é um passo de parser, não um padrão.

As regras são derivadas do [safe-anything](https://github.com/erkamyaman/safe-anything) v1.2.0, com algumas formas do commit posterior `e62c6a7` (MIT), creditado em `THIRD_PARTY_NOTICES.md`; os textos, ids e impressões digitais são do próprio JGates.

## Cadeia de suprimentos

As dependências diretas ficam em versões travadas no lockfile, com origem e integridade conferidas; as ferramentas Python usam `==`; a imagem de ferramentas tem a base por digest e todo binário baixado enquanto ela é construída é conferido por `sha256`. O teste `jgates/tests/server-routes-security.test.js` confere essas travas (lockfile, digests das imagens, versões Python), e as licenças estão em `THIRD_PARTY_NOTICES.md`. Instale o CLI pelo repositório no GitHub ou por uma release. O setup baixa a imagem de ferramentas correspondente do GitHub Container Registry pelo digest.

## Resultado falso ou antigo

Um resultado é vinculado ao plano, à configuração e ao estado do código (`analyzed`, `provenance`). Se um arquivo analisado muda durante o run, o resultado é marcado como `stale` e um `passed` vira `incomplete` (`INPUTS_CHANGED`). Um run reduzido (`reduced`, por `--skip`, por exemplo) nunca aparece como equivalente a um completo. Logs e hashes locais não substituem a confiança no executor.

## Modo governado

O `jgates ci` é o modo governado: as regras vêm de uma política externa conferida por SHA-256, o commit é analisado numa cópia limpa e o job não escolhe as próprias regras (sem `--skip`, `--waiver`, `--no-waivers`, `--plan` e afins; só valem as dispensas da política fixada, nunca o `.jgates/waivers.json` do projeto). O JGates não afrouxa esse modo e a interface, quando o detecta, bloqueia a edição. Os scanners que leem configuração da árvore analisada ficam fora do `jgates ci` (a ponte endurecida os cobre), o que vem de ferramentas que executam código do projeto é marcado como autodeclarado, e a política pode proibir ou fixar as imagens próprias do projeto (`execution.extensionImage`) e os efeitos dos serviços no computador. Detalhes em [CI](ci.pt-BR.md). Para impedir que o autor do código mude o gate, use a política externa e um runner controlado.

## Telemetria

Nenhuma telemetria é enviada pelo JGates. O Semgrep roda com `--metrics=off`; para os scanners de terceiros, o JGates não alega um controle que não tem.

## Reportar um problema

Não coloque segredos em issues. Descreva o comando, a saída de `jgates status` e o `runId`.

```bash
jgates status
```
