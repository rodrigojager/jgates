import { withDerived } from "../../adapters/linter/derived.js";
import { loadLinters } from "../../adapters/linter/descriptor.js";

export function rowKey(adapter: string, capability: string, stack: string): string {
  return `${adapter}#${capability}@${stack}`;
}

const bridge = ["A suíte padrão não comprova o suporte. A comprovação exige o teste básico da ponte com Docker (a imagem do sidecar baseada no MegaLinter)."];
const codeql = ["Nenhum teste do JGates executa o CodeQL real aqui. O teste usa um executável substituto que reproduz um relatório SARIF no formato do CodeQL."];
const javascriptOnly = ["Nenhum teste do JGates exercita um projeto que usa apenas JavaScript. O cenário de teste em TypeScript comprova o adaptador."];
const jestTypescript = ["Nenhum teste do JGates exercita um projeto Jest em TypeScript. O cenário de teste em JavaScript comprova o adaptador."];
const compose = ["Quando os testes precisam de serviços, eles vêm da seção compose."];
const fastCheck = ["Detecção estática de propriedades do fast-check."];
const chromium = ["Apenas Chromium."];

// Entries follow the order of the English limitations in each manifest row.
export const STACK_LIMITATIONS_PT_BR: Readonly<Record<string, readonly string[]>> = withDerived({
  "agent-config#agent-config@any": ["Lê apenas os arquivos de agentes do projeto, nunca a configuração de agentes da própria pessoa."],
  "build-check#typecheck@csharp": ["O dotnet build compila o arquivo de projeto do componente. A solução inteira fica fora da compilação."],
  "build-check#typecheck@fsharp": ["O teste de dotnet build cobre apenas C#. Projetos F# ainda não têm um cenário de teste."],
  "build-check#typecheck@go": ["Executa go build ./... e, se a compilação for bem-sucedida, go vet ./..."],
  "build-check#typecheck@javascript": ["Ainda não há um cenário de teste para projetos com checkJs. Componentes JavaScript ficam fora da verificação de tipos."],
  "build-check#typecheck@python": ["Um componente Python sem verificador configurado só é verificado quando uma instância do mypy ou do pyright define withoutConfig: defaults. Cada verificador usa seus próprios padrões e o mypy ignora stubs de terceiros ausentes."],
  "build-check#typecheck@rust": ["Executa cargo check --offline para os alvos padrão. Os avisos aparecem como achados não bloqueantes."],
  "build-check#typecheck@typescript": ["Executa tsc --noEmit -p tsconfig.json. As referências a outros projetos ficam fora da compilação (tsc -b)."],
  "build-check#typecheck@visualbasic": ["O teste de dotnet build cobre apenas C#. Projetos Visual Basic ainda não têm um cenário de teste."],
  "cargo-audit#dependencies@rust": [
    "Compara apenas versões de pacotes, sem análise de alcançabilidade.",
    "Validado com cargo-audit 0.22.2 real no Windows. A configuração da ferramenta cabe ao cliente em cada máquina, pois o JGates nunca a distribui nem a instala.",
  ],
  "cargo-test#coverage@rust": ["Cobertura de linhas do resumo JSON do llvm-cov. Os testes são instrumentados pelo cargo llvm-cov."],
  "cargo-test#integration@rust": compose,
  "cargo-test#properties@rust": [
    "Detecção estática de blocos proptest! e funções #[proptest]. A menor entrada que falha vem da mensagem de falha do proptest.",
    "Validado com cargo 1.99.1 real e proptest 1.x.",
  ],
  "cargo-test#tests@rust": ["Saída de texto do libtest, com doctests incluídos na contagem de testes.", "Validado com cargo 1.99.1 real no Windows."],
  "cargo-test#unit@rust": [
    "Com testes de integração em tests/, a execução unitária seleciona --lib --bins e os outros alvos de teste. Doctests rodam apenas na capacidade tests.",
    "Validado com cargo 1.99.1 real da imagem de ferramentas.",
  ],
  "clippy#lint@rust": ["Executa cargo clippy com o clippy.toml e as tabelas [lints] do projeto. Cada diagnóstico do compilador e do clippy vira um achado."],
  "codeql#dataflow@csharp": codeql,
  "codeql#dataflow@go": codeql,
  "codeql#dataflow@java": codeql,
  "codeql#dataflow@javascript": codeql,
  "codeql#dataflow@python": codeql,
  "codeql#dataflow@ruby": codeql,
  "codeql#dataflow@typescript": codeql,
  "dependency-cruiser#architecture@javascript": javascriptOnly,
  "dotnet-analyzers#lint@csharp": ["Executa dotnet build com EnableNETAnalyzers e AnalysisLevel latest-recommended. O .editorconfig do projeto define as severidades."],
  "dotnet-test#coverage@csharp": ["Cobertura de linhas do relatório Cobertura."],
  "dotnet-test#integration@csharp": compose,
  "dotnet-test#properties@csharp": ["Detecção estática de [Property] e Prop.ForAll."],
  "dotnet-test#unit@csharp": ["Validado com .NET SDK 10.0.403 real da imagem de ferramentas e xUnit 2."],
  "dotnet-vulnerable#dependencies@csharp": ["Validado com o .NET SDK real da imagem de ferramentas consultando nuget.org."],
  "env-files#secrets@any": ["Julga nomes de variáveis e contexto em arquivos de ambiente e no código de front-end, nunca o formato de uma chave."],
  "eslint#lint@javascript": javascriptOnly,
  "file-size#file-size@any": ["Mede apenas linhas por arquivo. Os limites de bytes por arquivo e de tamanho da alteração ficam a cargo da ponte de qualidade até sua desativação."],
  "format-check#format-check@csharp": ["O dotnet format verifica toda a formatação de uma solução ou projeto restaurado (C# e Visual Basic). Sem restauração, só verifica regras de espaços em branco."],
  "format-check#format-check@go": ["O comando gofmt -l lista arquivos com formatação diferente. O gofmt não tem opções próprias de configuração."],
  "format-check#format-check@python": ["Executa ruff format --check com as configurações [tool.ruff] do projeto."],
  "format-check#format-check@rust": ["Executa cargo fmt --check com o rustfmt.toml do projeto."],
  "format-check#format-check@typescript": ["Executa prettier --check. Os arquivos .prettierignore e .gitignore determinam quais arquivos entram na verificação."],
  "go-test#coverage@go": ["Cobertura de instruções a partir de -coverprofile."],
  "go-test#integration@go": compose,
  "go-test#properties@go": ["Detecção estática de chamadas a rapid.Check e quick.Check."],
  "go-test#unit@go": ["Validado com go 1.27.3 real da imagem de ferramentas."],
  "golangci-lint#lint@go": ["Executa golangci-lint run ./... com o .golangci.yml do projeto. Sem esse arquivo, usa os linters padrão."],
  "govulncheck#dependencies@go": [
    "Cobre apenas vulnerabilidades alcançáveis por chamadas. O modo binário não tem suporte.",
    "Validado com govulncheck 1.9.0 e Go 1.26.2 reais no Windows. A configuração da ferramenta cabe ao cliente em cada máquina, pois o JGates nunca a distribui nem a instala.",
  ],
  "hadolint#lint@any": ["Cobre Dockerfiles de projetos em qualquer linguagem. O próprio hadolint usa o ShellCheck para verificar o shell nas instruções RUN."],
  "jest#coverage@javascript": ["Cobertura de linhas do relatório json-summary."],
  "jest#coverage@typescript": jestTypescript,
  "jest#integration@javascript": compose,
  "jest#properties@javascript": fastCheck,
  "jest#unit@javascript": ["Validado com Jest 30 instalado na etapa de dependências."],
  "jest#unit@typescript": jestTypescript,
  "jscpd#duplication@any": ["O cenário de teste comprova apenas TypeScript. Outros formatos dependem do suporte a linguagens do próprio jscpd."],
  "migration-drift#migration@any": ["O linter de migrações SQL aplica regras de PostgreSQL apenas aos arquivos, sem iniciar serviços. Erros bloqueiam e avisos são reportados."],
  "migration-drift#migration@csharp": ["A comparação usa o modelo e seu snapshot. O banco de dados fica fora da leitura."],
  "migration-drift#migration@javascript": ["O cenário em TypeScript comprova o executor. Os projetos JavaScript executam a mesma CLI do Prisma."],
  "migration-drift#migration@python": ["O cenário com Alembic comprova a stack. O Django segue o mesmo contrato de códigos de saída."],
  "mutation#mutation@csharp": ["Comprovado com xUnit no motor de contêineres real e na imagem de ferramentas, com o mesmo formato de relatório JSON do StrykerJS."],
  "mutation#mutation@javascript": ["Comprovado com o executor de comandos do Stryker rodando node:test. Outros executores usam o mesmo formato de relatório JSON."],
  "mutation#mutation@python": ["Comprovado no Linux no contêiner quality-sidecar. No Windows, a etapa fica bloqueada e informa o motivo."],
  "mutation#mutation@typescript": ["Nenhum cenário de teste do JGates executa o Stryker em TypeScript. O formato do relatório JSON e o adaptador são os mesmos de JavaScript."],
  "oasdiff#api-compatibility@any": ["Apenas arquivos OpenAPI 3.x, sem extração de contratos a partir do código."],
  "performance#performance@csharp": ["Executa no mesmo processo (--inProcess) com o job curto."],
  "performance#performance@javascript": ["O cenário em TypeScript comprova o executor e o relatório."],
  "playwright#e2e@javascript": ["Apenas Chromium. O cenário JavaScript usa o executor e o relatório do cenário TypeScript."],
  "playwright#e2e@python": chromium,
  "playwright#e2e@typescript": chromium,
  "pytest#integration@python": ['A execução unitária exclui a seleção (--ignore ou -m "not <marker>"). Quando os testes precisam de serviços, eles vêm da seção compose.'],
  "pytest#properties@python": ["Detecção estática de testes com @given."],
  "quality-bridge#coverage@any": bridge,
  "quality-bridge#dependencies@any": bridge,
  "quality-bridge#duplication@any": bridge,
  "quality-bridge#iac@any": bridge,
  "quality-bridge#lint@any": bridge,
  "quality-bridge#sast@any": bridge,
  "quality-bridge#secrets@any": bridge,
  "quality-bridge#unit@any": bridge,
  "schemathesis#api-contract@any": ["Apenas APIs HTTP descritas em OpenAPI."],
  "semgrep#sast@any": [
    "O pacote incluído tem regras para JavaScript, TypeScript, Python, Go, C#, Rust, Java e PHP. Outras linguagens dependem das regras que o cliente fornece.",
    "O JGates nunca distribui as semgrep-rules oficiais. O comando tools prepare baixa regras do registro para uso do próprio cliente.",
  ],
  "semgrep#sast@java": ["Apenas SAST. Como Java não tem template de componente, o JGates não executa lint, verificação de tipos, testes ou preparação de dependências para essa linguagem."],
  "semgrep#sast@php": ["Apenas SAST. Como PHP não tem template de componente, o JGates não executa lint, verificação de tipos, testes ou preparação de dependências para essa linguagem."],
  "shellcheck#lint@any": ["Cobre scripts de shell de projetos em qualquer linguagem. O shebang ou a diretiva de cada script indica o dialeto do shell."],
  "supply-chain#supply-chain@any": ["Apenas arquivos de lock de npm e Python."],
  "vitest#coverage@javascript": javascriptOnly,
  "vitest#integration@typescript": ["A execução unitária exclui a seleção (--exclude ou --project=!<name>). Quando os testes precisam de serviços, eles vêm da seção compose."],
  "vitest#properties@typescript": fastCheck,
  "vitest#unit@javascript": javascriptOnly,
  "zap#dast@any": ["Apenas alvos HTTP. Varreduras autenticadas usam um cabeçalho vindo de uma variável de ambiente."],
  "zizmor#ci-cd@any": ["Apenas GitHub Actions."],
}, () => Object.fromEntries(loadLinters().map(({ descriptor }) => [
  rowKey(descriptor.id, descriptor.place.capability, "any"),
  [descriptor.text["pt-BR"].purpose],
])));
