# JGates: integrações do Quality e a matriz de capacidades

As integrações do Quality estão no catálogo padrão (interface e CLI) por padrão. Se uma delas roda depende da
detecção da stack, do perfil, do rigor, do escopo, dos pré-requisitos e das suas escolhas em cada execução. O Quality
nunca chama um modelo. Toda ferramenta roda na imagem de ferramentas do JGates, que tem todas elas exceto o CodeQL: nada
é instalado na sua máquina e nada é instalado durante uma execução. O `jgates setup` baixa a imagem, e a única integração
que você mesmo prepara é o CodeQL.

## A matriz de capacidade por stack

O suporte é declarado por capacidade e por stack, e só com evidência: uma fixture com defeito conhecido que a verificação
deve apontar, uma fixture limpa que ela deve aprovar e um teste citado pela matriz. Um parser de mentira ou o código de
saída de uma ferramenta, sozinhos, não são eficácia.

```bash
jgates tools matrix
jgates tools matrix --units
jgates tools distribution
```

Cada linha tem um estado: `validated` (há evidência), `customer-setup-required` (a verificação existe, mas você fornece a
preparação, então a suíte padrão não a prova), `unsupported` ou `not-applicable`. A linha também lista os
pré-requisitos, as versões da ferramenta e as limitações. `--units` acrescenta a visão por unidade.
O `jgates tools distribution` verifica se o registro de licença de cada adaptador (distribuído, preparado de fonte
autorizada ou fornecido pelo cliente) está completo e se cada pacote distribuído cumpre os termos da sua licença; é um
registro legal, e o lugar onde a ferramenta roda é sempre a imagem de ferramentas.

## As integrações

| Integração | Capacidade | De onde vem | Stacks e observações |
| --- | --- | --- | --- |
| Semgrep com o pacote de regras do JGates | `sast` | O Semgrep está na imagem de ferramentas; o pacote é distribuído | `tools.<id>.rulePack: jgates` seleciona o pacote (`jgates/packs/semgrep/jgates-semgrep`, regras originais do JGates, MIT). O pacote tem regras originais para oito linguagens (JavaScript, TypeScript, Python, Go, C#, Rust, Java e PHP) e para arquivos HTML e de configuração (veja abaixo), incluindo XSS, e cada uma é validada pelos gêmeos vulnerável e limpo da sua linguagem. Java e PHP também contam com linters ativados por arquivos, como PMD e PHPStan. Consulte o [catálogo de ferramentas](tools.pt-BR.md) para ver os perfis e as limitações. No perfil Essencial, o SAST fica desligado. O plano nomeia as linguagens que o pacote cobre e as do projeto que ele não tem; o resultado registra quantos arquivos de cada linguagem foram varridos. O modo dentro da imagem mantém a cópia antiga do pacote que está na imagem até ela ser reconstruída. As regras oficiais do registro do Semgrep nunca são distribuídas e não estão na imagem. |
| zizmor | `ci-cd` | Na imagem de ferramentas | Audita workflows do GitHub Actions. |
| oasdiff | `api-compatibility` | Na imagem de ferramentas | Precisa de um arquivo OpenAPI 3 e de uma referência git ou arquivo como base. Sem extração de contrato a partir do código. |
| Verificação de build | `typecheck` | Na imagem de ferramentas; vale a versão do próprio projeto | Validado para TypeScript, Python, Go, Rust e C#; JavaScript, F# e Visual Basic não são suportados. O template `typescript-tsc` ativa em qualquer `tsconfig.json`. |
| CodeQL | `dataflow` | Você o prepara | Não está na imagem. O `jgates tools prepare-codeql --accept-terms` registra o seu aceite dos termos do GitHub, baixa o bundle oficial e o guarda no volume `jgates-codeql`; até lá a verificação fica `incomplete` com `CUSTOMER_SUPPLIED`. O adaptador é exercitado com um substituto que reproduz um SARIF no formato do CodeQL; um CodeQL real não roda na suíte padrão. |
| Schemathesis | `api-contract` | Na imagem de ferramentas | Precisa de um arquivo OpenAPI 3 e de um alvo HTTP em execução (um [serviço](services.pt-BR.md): `service:<nome>:<porta>`). |
| ZAP | `dast` | Na imagem de ferramentas | Modos passivo e ativo contra um alvo HTTP em execução; o modo ativo ataca o alvo, então use só em sistemas seus. |
| Teste de mutação | `mutation` | As dependências do projeto, ou a imagem de ferramentas | Validado para JavaScript e Python; TypeScript depende da sua preparação. |
| Cadeia de suprimentos | `supply-chain` | Distribuído | Lê lockfiles (npm e Python); aponta scripts de instalação, hashes de integridade ausentes e fontes sem versão fixa ou não confiáveis. |
| Trivy em modo imagem | `dependencies` e `images` | Na imagem de ferramentas | Examina uma imagem de contêiner, não só o sistema de arquivos. |
| govulncheck | `dependencies` | Na imagem de ferramentas | Módulos Go; a base é a que o `jgates tools update-data` mantém. |
| cargo-audit | `dependencies` | Na imagem de ferramentas | Crates Rust; a base é a que o `jgates tools update-data` mantém. |
| cargo test | `tests` e `properties` | Na imagem de ferramentas | Crates Rust. Roda `cargo test --offline` sobre as dependências preparadas no volume do componente e lê a saída estável do libtest: um teste que falha é `cargo-test.test-failed`; uma propriedade do proptest que falha (função em um bloco `proptest!` ou marcada com `#[proptest]`, achada lendo os fontes) é `cargo-test.property-failed` com a entrada mínima que falha, mais as métricas `tests.property.total` e `tests.property.failed` quando o crate usa proptest. Os artefatos de build ficam na pasta da execução e a persistência de falhas do proptest fica desligada, então o projeto não é alterado. O template `rust-cargo-test` é adicionado pelo `jgates init` aos componentes Rust. Os testes e build scripts executam, então o resultado é autodeclarado no `jgates ci`. |

Para uma ferramenta que você mesmo prepara, o adaptador, as versões suportadas, os links oficiais e uma verificação de
prontidão já vêm prontos; o `jgates status` e o plano informam o que falta. Nada é baixado enquanto uma execução está em
andamento. Para uma ferramenta ou linguagem que não está na tabela, veja [suas próprias ferramentas](extension.pt-BR.md).

## Localização de dependências no Trivy

Os achados de dependência do Trivy mostram o arquivo examinado. Quando o scanner fornece os metadados do pacote,
a evidência do achado também mostra o caminho do pacote e os intervalos de linhas da declaração naquele arquivo.
Abra o achado no resultado do Quality ou consulte o campo `evidence` com `jgates report <run_id> --format json`.
Por exemplo, `package-lock.json:14–17` indica onde procurar a entrada no lockfile. Os identificadores e a localização
principal dos achados continuam compatíveis com os baselines e as dispensas existentes.

## Detecção de data races em Go

O Quality Gate pode rodar o detector de data races do Go nos testes do projeto avaliado. Por exemplo, se duas
goroutines de uma função testada atualizarem a mesma variável sem sincronização, o detector pode apontar os
acessos conflitantes. A detecção depende de os testes selecionados exercitarem o trecho de código.
O perfil Rigoroso (`builtin:strict`) e os perfis que o estendem ativam a detecção nos testes unitários e de
integração Go que executam. Os perfis Essencial e Equilibrado deixam a opção desativada, salvo configuração da instância.

Na interface, abra **Projeto > Ferramentas**, selecione a instância de testes Go e ajuste **Race
detection**. Você também pode acrescentar a opção à instância existente em `.jgates/tools.yml`. O template
padrão de Go traz instâncias separadas para testes unitários e de integração. Use `raceDetection: false`
em uma instância para substituir o padrão do perfil Rigoroso.

```yaml
schemaVersion: 1
tools:
  go-test:
    adapter: go-test
    raceDetection: true
  go-test-integration:
    adapter: go-test
    raceDetection: true
```

Pela CLI, `jgates api GET /api/forms/derived/instance/go-test --cwd . --json` consulta a configuração e a
revisão do arquivo. A mesma API de formulário aceita `PUT /api/forms/derived/key` com `op: "set"`,
`path: ["tools", "go-test", "raceDetection"]`, `value: true`, o arquivo do formulário e a revisão em
`expectedRevision`. Use `--stdin` ou `--body-file` para enviar o JSON. No CI governado, o perfil e as
configurações de cada instância vêm da política aprovada.

Confira as flags com `jgates plan --only tool:go-test --only tool:go-test-integration --json`. Execute as etapas
com `jgates run --only tool:go-test --only tool:go-test-integration --no-interactive`.
Ao ativá-la, o JGates usa cgo, roda `go test -race` e usa contadores atômicos se a cobertura de instruções
estiver selecionada. Uma corrida detectada aparece como falha de teste, com a localização no código do projeto
quando o diagnóstico indica uma. O log da saída padrão da etapa conserva o diagnóstico completo. A instrumentação
pode exigir mais tempo e memória.

## O pacote de regras: grupos e tipos de arquivo

O pacote Semgrep do JGates tem regras originais, chamadas `jgates.<tipo>.<nome>`, para **nove tipos de arquivo**: Python,
JavaScript (também TypeScript), Go, C#, Rust, Java, PHP, arquivos HTML (`.html`, `.htm`) e arquivos de configuração
(ajustes de servidor, de framework e de aplicação, como `.conf`, `.properties`, `.ini`, `.htaccess`, `web.config`,
`application.yml` e `appsettings.json`). Templates (Jinja, Blade, Razor, EJS, templates do Go, arquivos Vue) não são
lidos. Os arquivos de regras de um tipo de arquivo se dividem em **onze grupos**: interpreters, encoding, cookies-cors,
web-protocol, files, passwords-sessions, tokens-transport, crypto-params, errors-logging, configuration e signals. Os
arquivos anteriores (injection, taint, XSS, crypto-auth e deserialization) continuam como eram; os arquivos HTML têm um
grupo de marcação e os arquivos de configuração têm um grupo de servidor e um de framework. As bibliotecas que cada
família cobre estão no cabeçalho do seu arquivo de regras.

- **Quatro classes.** O pacote tem 711 verificações: 277 `ERROR`, 229 `WARNING`, 116 `INFO` comuns e 89 **Revisar**.
  As outras 113 regras são sinais, não achados (824 regras no total).
- **O que bloqueia.** `ERROR` e `WARNING` descrevem risco explícito no código encontrado, por exemplo a verificação
  de certificado TLS desligada, e bloqueiam nos rigores Equilibrado e Rigoroso como todo achado bloqueante.
  Revisar aponta uma proteção não visível onde a regra procura quando o comportamento arriscado é o padrão da biblioteca,
  por exemplo uma requisição de saída sem restrição visível de redirecionamento.
- **Informativos.** Uma verificação `INFO` comum enuncia uma política do padrão que muitos projetos sólidos não
  seguem. O resultado dela é um **achado informativo**: aparece, é contado à parte, é rotulado "não bloqueia a validação"
  e nunca pode ser dispensado.
- **Revisar.** Uma regra Revisar usa `severity: INFO` e `metadata.class: review`, mas seu achado não é informativo.
  Aparece em **Para revisar**, contado separadamente dos bloqueantes e informativos nos resultados, histórico e
  comparações. Nunca bloqueia em nenhum perfil, rigor ou modo, nunca muda o código de saída e nunca examina um requisito
  ASVS. Pede que uma pessoa examine a ocorrência; não estabelece uma vulnerabilidade.
  **Marcar como revisado** registra seu motivo e data final como dispensa por ocorrência no `.jgates/waivers.json`
  do projeto (`jgates waivers add` no CLI). Retira a ocorrência de Para revisar e a lista como revisada com as dispensas;
  Revisar sozinho nunca produz "aprovado com N dispensas". Dispensas vencidas ou desatualizadas, e
  `jgates run --no-waivers`, devolvem a ocorrência a Para revisar.
- **Sinais.** O grupo `signals` tem regras minúsculas (`jgates.<tipo>.uses-<etiqueta>`) que só registram que uma varredura
  viu uma tecnologia (GraphQL, WebSocket, JWT, XML, e-mail e semelhantes). Os resultados delas nunca são achados; o [mapa
  de cobertura ASVS](asvs-coverage.pt-BR.md) as usa para sugerir "não se aplica".
- **Requisitos.** Cada regra nomeia os requisitos do ASVS para os quais foi escrita. É uma declaração de intenção: só o
  mapeamento revisado faz uma verificação contar no mapa.
- **Motor.** As regras foram escritas para o Semgrep 1.100 ou mais novo e verificadas por último com o Semgrep 1.184.0 (a
  versão da imagem de ferramentas).

## Subdimensões do Quality

Os seis domínios dos mascotes se organizam em subdimensões. Elas só organizam a apresentação: uma verificação tem um
domínio primário e uma subdimensão, então nenhuma execução é contada duas vezes, e uma subdimensão sem verificação
selecionada aparece como não coberta.

- Quality: lint, types, builds, maintainability, reliability, api-compatibility.
- Security: injection, authorization, tenant-isolation, secrets, cryptography, privacy, business-logic, runtime-evidence, hardening (configuração, tratamento de erros e disponibilidade; "endurecimento" na interface).
- Dependencies: vulnerabilities, licenses, supply-chain.
- Tests: unit-integration, contracts, properties, mutation, regressions, post-patch.
- Architecture: layer-boundaries, cycles, cross-module-effects, invariants.
- Infrastructure: iac, ci-cd, deployment, images.

As subdimensões de Security também são a segunda forma de ler o [mapa de cobertura ASVS](asvs-coverage.pt-BR.md): cada
requisito mapeado nomeia as suas subdimensões, e as regras do pacote Semgrep que acompanha o JGates e as verificações do
Gitleaks, do ZAP e de dependências só alimentam o mapa quando realmente rodaram. O mapa diz o que foi examinado, nunca
que um projeto atende ao padrão.

## O limite de tempo de uma ferramenta

Toda ferramenta roda sob o `execution.timeoutSeconds` do `jgates.yml` (30 minutos quando ele não está definido). Um
`timeoutSeconds` na chave da própria ferramenta no `.jgates/tools.yml` é aplicado pelos adaptadores externos: ele vale
mais que o valor global para aquela ferramenta, aparece como o limite dos itens dela no plano e entra no hash do plano.
A página da ferramenta mostra o limite que vale e de onde ele vem: da ferramenta, do `jgates.yml` ou do padrão do JGates.

## Limitações

- Uma linha `customer-setup-required` não é provada aqui; a matriz diz isso em vez de esconder.
- O macOS não foi testado em máquina real.
- As regras oficiais do registro do Semgrep têm uma licença que não permite redistribuição, então nunca são distribuídas.
- Os dados offline do OSV cobrem só npm, PyPI, Go, crates.io e NuGet; o Trivy usa as verificações embutidas; os testes e2e do Playwright rodam só no Chromium (veja [limitações](limitations.pt-BR.md)).

## O que conta como evidência de execução

Uma etapa obrigatória precisa demonstrar trabalho executado, medição confiável ou comparação concluída. O JGates concilia relatórios com os códigos de saída. Uma falha conhecida pode bloquear mesmo sem seus detalhes. Uma suíte só com casos pulados informa que nada foi executado. Cobertura e mutação comparam as contagens originais antes do arredondamento para exibição. Uma proporção sem denominador aparece como não medida. Os achados são classificados e comparados com as dispensas antes de aplicar os limites de exibição ou de envio ao agente.

Em `policy.rules`, defina `threshold` em `tests.<capability>.executed.minimum`, `tests.<capability>.skipped.maximum` ou `tests.<capability>.skipped.maximumPercent`. Use a capacidade aplicável (`unit`, `tests`, `integration` ou `e2e`) e acrescente `.<component>` para sobrescrever o limite daquele componente. A porcentagem de casos pulados usa a soma dos executados e pulados. Playwright e pytest mostram casos executados, falhas esperadas e aprovações inesperadas separadamente dos erros de suíte. Uma política estrita de instabilidade informada no relatório torna bloqueantes os casos instáveis do Playwright. Um código de falha sem explicação é um erro de execução.

O Jest preserva cada asserção com falha e sua localização. O Vitest liga falhas ao teste correspondente e identifica arquivos de benchmark por caminho relativo ao workspace. O Cargo informa falhas por binário e preserva falhas conhecidas mesmo sem nomes dos casos. O adaptador .NET reconhece componentes sem suíte de testes e combina a cobertura do Coverlet por assembly e linha de código. A formatação .NET informa a cobertura do restore por membro e preserva falhas de espaços em branco quando a cobertura fica incompleta.

Os limites de linhas contam LF, CRLF e CR em UTF-8 e UTF-16 com BOM. Entradas ilegíveis ou codificações incompatíveis deixam a cobertura incompleta. Uma linha de base obrigatória de desempenho exige medições comparáveis e mostra os dois inventários. Verificações de migração conciliam achados com a saída do processo, e o Squawk aceita caminhos SQL com espaços internos. O jscpd combina as exclusões com a configuração efetiva. A comparação OpenAPI prepara a árvore da base para resolver referências relativas naquela revisão e preserva localizações dos dois lados. Compilações de bibliotecas Go enviam a saída ao dispositivo nulo antes do vet. A ponte do Trivy reconhece o relatório oficial de sistema de arquivos vazio.
