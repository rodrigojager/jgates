# JGates: os métodos Semantic

Um método Semantic é um modo revisado de investigar o código com um modelo. Liste-os, com a disponibilidade:

```bash
jgates semantic methods
jgates semantic plan --method general-review
```

`--method <id>` escolhe um (vários, separados por vírgula, cada um roda como sua própria revisão). As telas oferecem a
mesma escolha como caixas de seleção, com Revisão geral marcada por padrão. `--purpose general-review` e
`--purpose security` continuam como atalho para `--method general-review` e `--method security-audit`; com os dois, os
métodos vencem. Um método que precisa de uma entrada que a execução não tem (um patch, um lockfile) é informado como `unavailable` com um
código de motivo (`METHOD_NOT_APPLICABLE` e o código do próprio método), não gasta nenhuma chamada ao modelo e nunca
aparece como favorável.

Vários métodos formam uma fila: rodam um depois do outro, cada um como a sua própria execução, com ID e resultado
próprios. Na interface, o início leva a uma tela única para a fila inteira. O cartão **Fila de revisões**, à direita,
lista cada método com o seu estado (na fila, rodando, aprovada, ajustes necessários, incompleta, inválida, cancelada, não se
aplica, não rodou) e o progresso geral; o painel ao lado é a tela de execução de uma revisão e acompanha a que está
rodando até você escolher outra linha (**Voltar para a que está rodando** retorna). Recolher o cartão deixa um bloco
compacto com o progresso geral acima do painel. **Cancelar a fila** para a revisão que está rodando e encerra a fila;
as revisões que já terminaram ficam como estão. O endereço de qualquer execução da fila abre a fila com aquela
revisão escolhida.

Quando a fila termina, ela abre no **Relatório final**, a primeira linha da fila: o veredito em uma frase, quantas
revisões foram aprovadas, pedem ajustes, não concluíram ou não se aplicam, e os achados de todos os métodos em uma lista,
por gravidade ou por método. O mesmo problema encontrado por mais de um método (mesma categoria e mesmo título)
aparece uma vez, com todos os arquivos e todos os métodos que o encontraram. **Revisões que não concluíram** lista cada
uma com o motivo no idioma da interface. **Copiar para o agente** dá um texto seguro para um agente de código: a regra
de corrigir o código e nunca os critérios, os achados marcados como dado e o comando para rodar de novo os mesmos
métodos; nada é enviado a lugar nenhum. **Exportar Markdown** e **Exportar JSON** salvam o mesmo relatório como
documento. O resultado de uma revisão avulsa tem as mesmas três ações, e o terminal entrega o mesmo relatório com as
mesmas palavras: `jgates semantic report <run_id>` (veja [o guia dos gates](gates.pt-BR.md#execuções-semantic)). O
relatório é calculado a partir das revisões a cada vez; é uma leitura do código por IA, não uma verificação
determinística.

## Os métodos Semantic

| Método | Escolhido | O que faz |
| --- | --- | --- |
| `general-review` | por padrão | Seis dimensões (correção, testes, segurança, manutenibilidade, arquitetura, desempenho): planejamento de evidência, caça, uma passada de cobertura que lê qualquer arquivo do escopo que nenhuma etapa declarou como lido, e uma etapa de contestação; o host decide o que foi examinado e o que está pendente. |
| `security-audit` | sob demanda | A base de auditoria de segurança da Cloudflare: reconhecimento, planejamento de cobertura, caça, crítico de cobertura, uma passada de cobertura que lê o que ficou sem ler enquanto houver orçamento, refutação por candidato e verificação. Regras de ignore do controle de versão, dicionários de ortografia, documentação e arquivos sem código ficam fora do que ela examina (aparecem como fora do foco do método) e nunca a tornam incompleta; manifestos de dependências, lockfiles e arquivos de build ou deploy são examinados. |
| `differential-review` | sob demanda | Revisa uma mudança (escopo incremental) pelo que ela quebra; uma passada de cobertura lê qualquer arquivo alterado que nenhuma etapa declarou como lido. Adaptado da Trail of Bits. |
| `variant-analysis` | sob demanda | Parte de um achado conhecido e procura a mesma causa raiz em outros lugares. Adaptado da Trail of Bits. |
| `insecure-defaults` | sob demanda | Procura configurações padrão inseguras que falham aberto. Examina os arquivos de configuração, o código que lê configurações e os manifestos de deploy; testes e fixtures nunca são configuração, seja qual for o nome. O reconhecimento lista todo arquivo que leu, então um arquivo com nome de configuração que não é configuração continua examinado, e uma passada de cobertura lê qualquer arquivo que ele precisa examinar e que nenhuma etapa declarou. Adaptado da Trail of Bits. |
| `cross-component` | sob demanda | Raciocina entre fronteiras de componentes e agrupa achados com a mesma causa raiz. Trabalho original do JGates. |
| `property-reasoning` | sob demanda | Enuncia as invariantes de código de limites, autorização e parsing, argumenta cada uma contra o código e propõe testes de propriedade. Trabalho original do JGates. |
| `post-patch-validation` | sob demanda | O reprodutor falha antes de um patch e passa depois? Quem executa é o host, não o modelo. Examina o código alterado que o reprodutor exercita; os outros arquivos do patch ficam fora do foco dele. Trabalho original do JGates. |
| `supply-chain-assessment` | sob demanda | Interpreta os sinais de instalação e de procedência dos lockfiles. Trabalho original do JGates. |
| `dependency-deployment` | sob demanda | Rastreia uma versão afetada conhecida em cada build de produção declarado, com evidência do código. |
| `confirm-by-reproduction` | só quando você pede, depois de uma execução | Tenta reproduzir os achados `needs-validation` de uma execução anterior com um teste que roda em contêiner. Trabalho original do JGates. |
| `asvs-review` | só quando você pede, depois de uma execução Quality | Uma revisão do código por IA contra os requisitos do ASVS que nenhuma verificação determinística examinou, uma resposta por requisito. Trabalho original do JGates. |

### Revisão geral

A revisão geral é a revisão do dia a dia, feita como um mantenedor cuidadoso faria. O agente planeja o que ler, testa hipóteses específicas contra o código que leu, e um contexto independente contesta cada problema relatado. Ela examina seis dimensões, e em cada uma procura as coisas abaixo; uma delas quebrada é um problema a relatar.

| Dimensão | O que precisa valer |
| --- | --- |
| Correção funcional | O objetivo da mudança é cumprido; os caminhos de erro funcionam, não só o caminho feliz; nada que funcionava quebra; o estado fica consistente entre banco, cache, fila e interface; os limites valem (nulo, vazio, zero, erro por um, fuso horário, codificação, precisão, atualização concorrente); toda API, campo e contrato chamado existe no projeto; uma falha nunca fica escondida de quem chamou. |
| Testes e regressão | Uma regra de negócio alterada tem teste de comportamento; uma correção de bug tem teste de regressão; os testes verificam comportamento observável e não escondem com mocks o que a mudança protege; os casos-limite críticos estão cobertos; um teste alterado não reduz a confiança. |
| Manutenibilidade | Sem complexidade, duplicação ou caminhos mortos desnecessários; um helper local que já existe é usado; nenhuma validação, tratamento de erro, observabilidade ou teste útil é removido sem motivo; sem tipos afrouxados nem fallback silencioso; os comentários dizem a verdade. |
| Arquitetura | Os contratos públicos (API, eventos, schema, armazenamento) são preservados ou têm caminho de migração; a lógica de domínio fica onde o projeto a coloca; nenhuma abstração genérica para um único uso; uma refatoração reduz a complexidade em vez de mudá-la de lugar; sem dependência circular entre módulos. |
| Desempenho e confiabilidade | Sem trabalho sem limite sobre dados grandes ou controlados pelo usuário; listas e buscas paginadas onde o volume importa; sem operação bloqueante em caminho quente; entrada e saída externa com timeout, cancelamento, idempotência e repetição limitada; recursos liberados; a interface não renderiza repetidamente à toa. |
| Segurança semântica | Autenticação e autorização não podem ser contornadas; nenhum limite de privilégio ampliado sem motivo; a entrada externa é validada no limite certo antes de uma operação privilegiada; sem acesso entre clientes (tenants); operações arriscadas de arquivo, rede, template ou comando têm restrições; os erros não revelam detalhes internos; uma dependência nova é justificada. Nunca procura segredos nem dados pessoais. |

Ela também segue estas regras:

- **Não repete as verificações determinísticas.** Resultado de build, lint, formatação, tipos e testes, e o que os scanners provam, pertencem ao gate de Qualidade. A revisão relata só o que exige raciocinar sobre o que o código faz, e nunca gosto pessoal.
- **Código gerado por IA recebe mais rigor:** APIs ou pacotes inventados, código que só funciona para o exemplo de um prompt, testes que escondem o bug com mocks, fallback silencioso, tipos afrouxados, comentários falsos, segurança só aparente.
- **A gravidade tem uma régua.** `blocking`: defeito concreto que tem de impedir a aprovação (requisito ausente, regressão, contorno de autorização, contrato quebrado sem migração, perda de dados, trabalho sem limite em caminho quente). `important`: corrigir no mesmo ciclo (regra de negócio sem teste de comportamento, correção de bug sem teste de regressão, complexidade muito acima do necessário). `suggestion` e `nit` nunca bloqueiam.
- **Todo problema cita arquivo e linha**, diz o que quebra e para quem, e aponta a menor correção.

**Revisar só o que mudou.** Com o escopo incremental (o que mudou entre uma base e um alvo, mais as alterações não commitadas que você escolher), os arquivos alterados são os assuntos, e cada etapa recebe também a própria alteração, calculada pelo JGates em relação à base: as faixas de linhas adicionadas ou reescritas em cada arquivo, as linhas removidas com o texto que tinham, as funções mexidas, quem as chama e os testes que as citam. O agente é instruído a revisar a mudança e o que ela afeta, lendo o resto de cada arquivo como contexto, e a relatar um problema em código que a mudança não tocou só quando a mudança o causa ou o torna alcançável. A contestação de cada problema recebe a alteração do arquivo que ele aponta. No escopo completo ou selecionado nada disso é enviado: os arquivos são revisados como estão. Para comparar o antes e o depois a fundo (proteções removidas, regressões, chamadores quebrados pela mudança), acrescente a revisão diferencial.

Não há nota numérica. A revisão termina **aprovada** só com sugestões e detalhes, **pede ajustes** com um problema importante confirmado (ou um sério ainda não confirmado), **reprovada** com um problema bloqueante confirmado, e **incompleta** quando uma dimensão ou um arquivo do escopo não foi examinado. Um arquivo só conta como examinado quando o agente diz que o leu (na lista de arquivos que o plano dele leu, ou como arquivo revisado de uma dimensão que ele examinou); os arquivos que um plano pretende ler não contam, então um agente que não conseguiu ler nada nunca termina aprovado. Uma dimensão que o plano considerou não aplicável ao escopo, com o motivo, é mostrada assim e não torna a revisão incompleta. Quando o planejamento e a caça deixam um arquivo do escopo sem declarar (muitas vezes um que parecia irrelevante), uma passada de cobertura o entrega a um contexto novo, que o lê e diz em uma linha o que ele tem para a revisão, ou que não tem nada; a revisão só fica incompleta se algum arquivo continuar sem leitura. As contestações julgam primeiro os problemas mais graves; quando o orçamento de chamadas acaba e só restam sugestões e detalhes, eles aparecem como não validados e a revisão continua completa, porque nunca bloqueiam.

### Confirmar por reprodução

Este método parte de uma execução Semantic concluída, de um método que lê o código, e tenta resolver por execução os achados `needs-validation` dela. Nada é reproduzido sem você pedir: nenhum perfil, modelo ou padrão o liga. No resultado Semantic, cada um desses achados tem **Tentar reproduzir** e a lista tem **Tentar reproduzir todos (N)**; o terminal faz o mesmo:

```bash
jgates semantic run --method confirm-by-reproduction --from <sem_...> [--finding C1]
```

- O custo aparece antes de qualquer coisa começar: quantos achados serão tentados, o máximo de chamadas ao modelo que ele pode gastar (o orçamento da execução) e que ele roda os testes do projeto em um contêiner sem rede.
- Um contexto por achado escreve um único teste, no framework de testes do projeto (pytest ou `node:test`), que falha enquanto o defeito existe. O host, não o modelo, o coloca numa cópia do projeto e o roda num contêiner efêmero da imagem de ferramentas: sem rede, sem root, árvore somente leitura e limites de memória, processos e tempo. Um segundo contexto, novo, julga se a falha é o defeito que o achado descreve, um defeito do teste ou do ambiente.
- Um achado é **confirmado por execução** (base de evidência `execution`) só quando o teste rodou, falhou e o julgamento atribui a falha ao defeito. A execução anterior nunca é reescrita: o resultado dela mostra o achado como confirmado, com um link para a execução da reprodução, o teste e a saída mascarada.
- Qualquer outro caso (o teste passou, não carregou, foi recusado, o ambiente falhou, o orçamento acabou, ou o revisor não encontrou um teste determinístico que mostre o defeito e disse por quê, caso em que nada é escrito nem executado) deixa o achado `needs-validation` e mostra "reprodução tentada" com o motivo. **Uma reprodução que falha nunca rejeita um achado nem reduz a sua gravidade.**
- Um teste que reproduziu vira uma proposta de teste de regressão, aplicada só por `jgates regressions incorporate <id> --approve`.
- Ele não se aplica, com um código de motivo e sem chamada ao modelo, quando não há motor de contêineres ou imagem de ferramentas, quando as dependências do componente do achado não estão preparadas (`jgates deps prepare`), quando nenhum executor aceito (pytest, `node:test`) roda o arquivo do achado (`TEST_RUNNER_NOT_SUPPORTED`; Jest, Vitest, `go test`, `cargo test` e `dotnet test` ainda não são aceitos) ou quando a execução anterior não tem achado `needs-validation`. A tela então mostra a ação desabilitada com o motivo.
- Nunca faz parte do `jgates ci`, e a decisão de Qualidade fica intacta.

### Revisão ASVS

Este método lê o código contra os requisitos do OWASP ASVS que o mapa de cobertura da última execução Quality não mostra como examinados por uma verificação determinística e que você não registrou como não se aplicando. Nada o executa se você não pedir: nenhum perfil, modelo ou padrão o escolhe, e `jgates ci` nunca o executa. Escolha **Revisão ASVS** na lista de métodos das telas Semantic (dá para marcar pelo teclado, como os outros) ou no terminal:

```bash
jgates semantic plan --method asvs-review
jgates semantic run --method asvs-review
```

- Antes de qualquer coisa começar, o plano diz quantos requisitos serão revisados (por capítulo do ASVS, um contexto novo cada), qual execução Quality o mapa usou para decidir isso e o máximo de chamadas ao modelo que ele pode gastar. A tela pede que você confirme esse custo antes de habilitar **Iniciar**.
- Ele precisa de uma execução Quality concluída. Sem ela, não se aplica, com o motivo `ASVS_REVIEW_NO_QUALITY_RUN` e sem chamada ao modelo: valide o projeto primeiro. Também não se aplica, com um motivo, quando não sobra nada a revisar ou o mapa de cobertura não pode ser lido.
- Para cada requisito o modelo responde **examinado** (os arquivos e linhas que leu, e se achou uma violação) ou **não examinável** com o motivo: diz respeito ao sistema em execução, a uma pessoa ou processo, ou está fora do escopo. O host recusa uma resposta "examinado" que cita um arquivo sem evidência de exame ou uma linha fora do código-fonte registrado. A execução registra o motivo como lacuna.
- O resultado lista os requisitos examinados e os não examináveis, com os motivos, e diz que se trata de uma revisão do código por IA. Uma violação candidata é uma pista que continua `needs-validation` até uma pessoa validar.
- O mapa ASVS conta uma resposta "examinado" à parte das verificações determinísticas, como revisão do código por IA, e só onde uma entrada de mapeamento revisada permite; "não examinável" não dá nada. Nunca é uma declaração de que um requisito está atendido.

### Dependências no artefato de produção

Dois serviços podem compartilhar um lockfile e distribuir dependências diferentes. Use este método quando você
souber qual pacote e versão um advisory afeta e quiser entender como o build de produção de cada serviço os usa.

Adicione `.jgates/dependency-deployment.json` ao código em revisão. Informe o advisory, o pacote e a versão exata
e liste a receita de build de cada serviço, com caminhos relativos à raiz do projeto. Preencha `buildTarget` quando
o serviço selecionar um estágio ou alvo específico.

```json
{
  "schemaVersion": 1,
  "advisories": [{ "id": "CVE-2021-23337", "package": "lodash", "version": "4.17.15" }],
  "services": [
    { "name": "api", "recipe": "services/api/Dockerfile", "buildTarget": "production" },
    { "name": "worker", "recipe": "services/worker/Dockerfile" }
  ]
}
```

O arquivo aceita até 24 combinações de advisory e serviço. Na tela do Semantic, selecione **Dependências no
artefato de produção** e inclua no escopo o arquivo de entrada, as receitas, os manifests, os lockfiles e o
código relevante. Pelo terminal, use o mesmo escopo para a prévia e a execução. Para limitar a revisão, repita
`--path` com os arquivos ou diretórios necessários.

```bash
jgates semantic plan --method dependency-deployment
jgates semantic run --method dependency-deployment
```

O modelo acompanha a versão da declaração da dependência até a receita de build de cada serviço. Um novo contexto
verifica o mesmo código de forma independente. O JGates confere as linhas citadas e registra o motivo e os caminhos
das duas etapas no resultado do Semantic e em `evidence/dependency-deployment/assessment.json`. Cada combinação
aparece como **incluída no artefato**, **usada só no build**, **excluída** ou **indeterminada**. Um resultado
indeterminado deixa a revisão incompleta. O resultado descreve o código e a configuração de build revisados.
Nenhum build é executado. Em Go, um advisory pode indicar um `goSymbol` como `package.Function`. O relatório
mostra uma chamada citada no código de produção separadamente da inclusão do pacote.

## Personalizar o que a IA verifica

Cada método diz ao modelo o que procurar por meio de texto: um objetivo para o método, instruções para cada uma das etapas e, na revisão geral, um bloco de critérios. Você pode substituir qualquer parte desse texto e acrescentar critérios seus, de modo que um método vire a sua versão dele. Isso é feito com arquivos Markdown no projeto, dentro de `.jgates/ai-review/`:

| Arquivo | O que faz |
| --- | --- |
| `.jgates/ai-review/extra.md` | é acrescentado a todas as etapas de todos os métodos |
| `.jgates/ai-review/<method>/extra.md` | é acrescentado a todas as etapas daquele método |
| `.jgates/ai-review/<method>/<stage>.append.md` | é acrescentado depois das instruções daquela etapa |
| `.jgates/ai-review/<method>/<stage>.md` | substitui as instruções daquela etapa |
| `.jgates/ai-review/<method>/objective.md` | substitui o objetivo do método |
| `.jgates/ai-review/<method>/criteria.md` | substitui os critérios do método (a revisão geral tem critérios) |

`<method>` é um ID de método da tabela acima e `<stage>` é o ID de uma das etapas dele. Liste-os, com o estado de cada parte (padrão ou personalizada) e o arquivo que decide isso:

```bash
jgates semantic prompts
jgates semantic prompts --method general-review
```

A interface local faz o mesmo sem arquivos escritos à mão: **Revisar com IA > Instruções** lista cada método com as partes dele, mostra o texto padrão de cada uma e grava ou remove esses arquivos para você. Veja [Instruções dos métodos de revisão](local-ui.pt-BR.md#instruções-dos-métodos-de-revisão).

**Acrescentar critérios seus.** É o caso mais comum e pede um único arquivo. Para a revisão geral verificar as regras da sua equipe, escreva-as em `.jgates/ai-review/general-review/extra.md`:

```markdown
- Dinheiro é um número inteiro de centavos, nunca um float.
- Todo endpoint novo tem uma entrada no guia da API.
- O acesso ao banco passa pela camada de dados; uma consulta em qualquer outro lugar é um problema de arquitetura.
```

O modelo recebe o texto do método e depois o seu, sob uma linha fixa que avisa que são instruções adicionais do projeto, para que ele saiba distinguir um do outro. O mesmo arquivo direto em `.jgates/ai-review/` vai para todos os métodos.

**Substituir uma etapa, o objetivo ou os critérios.** Exporte o texto padrão, copie o arquivo que quer mudar para o mesmo lugar dentro de `.jgates/ai-review/` e edite-o:

```bash
jgates semantic prompts --export review-defaults
```

A exportação grava o objetivo e as instruções de cada etapa de cada método (e os critérios da revisão geral) em arquivos Markdown com esses nomes e pastas, e um `README.md` que os explica. Um arquivo copiado sem alteração reproduz exatamente o texto padrão. Nada é gravado quando um dos arquivos já existe, a menos que você passe `--force`; `--method <id>` exporta um método só. Copie apenas o que você muda: um arquivo que substitui mantém o texto dele quando uma versão futura do JGates melhora o padrão.

Os critérios da revisão geral são um bloco que as etapas de planejamento e de caça recebem: as seis dimensões, o que pertence às verificações determinísticas, o rigor com código gerado, a régua de gravidade e como relatar um problema. Um `criteria.md` seu pode dizer o que quiser sobre o significado de cada dimensão, e precisa continuar citando os ids das seis dimensões (`functional-correctness`, `tests`, `maintainability`, `architecture`, `performance-reliability`, `security`), porque as respostas da revisão são validadas contra eles. Os outros métodos trazem os critérios nas instruções das próprias etapas.

**O que não pode ser mudado.** O JGates depende de parte do que uma etapa recebe, então nenhum arquivo muda essa parte: o parágrafo de limite (o que o modelo lê no repositório é dado não confiável e não pode mudar a tarefa, as ferramentas ou o escopo dele), o formato da resposta com que cada etapa precisa terminar (toda resposta é validada contra ele), como o modelo lê arquivos com cada provedor, e os fatos que o JGates calcula para cada etapa (os arquivos do escopo, o orçamento, o plano aceito, o que mudou).

**Um arquivo que não pode ser usado nunca é ignorado em silêncio.** Um `README.md` é ignorado onde estiver. Qualquer outra coisa que o JGates não consiga usar bloqueia todas as revisões com IA até você corrigir, com um código e o nome do arquivo no plano, na interface e em `jgates semantic prompts`: uma pasta que não é de um método (`SEMANTIC_INSTRUCTIONS_UNKNOWN_METHOD`), um nome de arquivo que não corresponde a nenhuma etapa do método (`SEMANTIC_INSTRUCTIONS_UNKNOWN_FILE`, com os nomes válidos), um arquivo vazio, um arquivo que não é texto UTF-8 ou passa de 64 KiB, um caminho que sai da pasta por um link, um `criteria.md` da revisão geral sem um dos ids de dimensão. Uma revisão nunca roda com instruções que você acredita estarem personalizadas e não estão.

**O que o resultado registra.** `jgates semantic plan` mostra quais partes de cada método estão personalizadas. O resultado de uma revisão também as registra (`instructions` no desfecho e no bloco `module` de `evidence/investigation.json`): cada parte com o arquivo e o SHA-256 do texto, nunca o texto. Nos métodos adaptados da Cloudflare e da Trail of Bits, a procedência de uma execução personalizada diz `customized: true`, e o relatório da auditoria de segurança diz o mesmo: a execução não usou apenas o texto de origem. Uma revisão que parou não é retomada depois que um arquivo de instruções mudou.

**Uso governado.** Os arquivos são lidos da pasta de onde a configuração da revisão é lida. Quando ela é uma pasta de política de CI separada do projeto, vale apenas o `.jgates/ai-review/` da política e os arquivos do próprio projeto são ignorados, de modo que uma mudança em revisão não consegue afrouxar a própria revisão; o registro então diz `source: policy`. Numa pasta de política eles são arquivos dentro de `.jgates/` como o restante da política, então o hash que fixa a política os cobre. `jgates semantic prompts --cwd <folder>` lista e confere os arquivos de uma pasta de política.

## Fontes, versões fixadas e atribuição

- A auditoria de segurança adapta [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill)
  fixado em `c1c8a8c1471069fb0e188eeaff69b8e8db6564a8` (MIT, Cloudflare, Inc.), incluído em `jgates/vendor/cloudflare-security-audit`.
- Differential review, variant analysis e insecure defaults adaptam [trailofbits/skills](https://github.com/trailofbits/skills)
  fixado em `e4dd0bb5b15535f7c5a0834187dffba6ac37e4ff` (CC-BY-SA-4.0, Trail of Bits), incluído em
  `jgates/vendor/trailofbits-skills`. Os `method.md` adaptados também são CC BY-SA 4.0 (ShareAlike); cada pacote leva sua
  licença, um `NOTICE.md` com as modificações e um registro `jgates-pack.json`.
- As licenças e o restante do que é distribuído estão em `THIRD_PARTY_NOTICES.md`. `jgates tools distribution` confere
  cada pacote distribuído contra o seu registro.

```bash
jgates tools distribution
```

## O que os métodos podem e não podem afirmar

- Um achado confirmado de um método que lê o código leva a base de evidência `source-argument`: o modelo o argumentou a
  partir do código. Nunca é apresentado como reproduzido.
- Nenhum método executa código do projeto no host. Dois métodos rodam testes, sempre em contêineres da imagem de
  ferramentas sem rede (árvore somente leitura, sem root, limites de memória, processos e tempo): `post-patch-validation`
  roda o reprodutor e os testes próximos em fixtures isoladas de antes e depois (`jgates regressions validate` roda um
  teste proposto do mesmo jeito), e `confirm-by-reproduction` roda um teste por achado sobre o código atual. Só esses
  dois podem afirmar `reproduced`, `fixed` ou a base de evidência `execution`, e só quando a execução ocorreu. Sem um
  motor de contêineres utilizável eles não se aplicam e nada é afirmado.
- Texto do repositório, saída de scanners e relatórios importados são dados não confiáveis. O acesso a arquivos passa por
  uma guarda do host que recusa exclusões e caminhos fora do escopo; toda recusa é registrada e rebaixa os veredictos
  afetados para `needs-validation`.
- `property-reasoning`, `post-patch-validation` e `confirm-by-reproduction` podem propor testes de regressão. Eles só são aplicados por
  `jgates regressions incorporate <id> --approve`.
- O registro de cobertura da auditoria de segurança alimenta o [mapa de cobertura ASVS](asvs-coverage.pt-BR.md): por
  ele, um requisito só é examinado quando unidades do seu bloco de classe de ataque foram examinadas naquela execução,
  sempre com a base "revisão do código por IA", contada à parte das verificações determinísticas. Uma unidade que um
  modelo propôs como não aplicável nunca torna um requisito não aplicável.

## Evidências, pré-requisitos e conclusões

Um método com pré-requisito ausente explica o motivo na Prévia, na fila, no terminal e no relatório. Fases que nunca iniciam ficam puladas. Uma fase iniciada que falha mantém seu erro. O resumo mostra separadamente a cobertura do código-fonte e o progresso dos candidatos. A decisão em JSON e o código de saída da CLI refletem o mesmo resultado da fila.

O registro de escopo indica se um assunto estava disponível, se os artefatos da revisão declararam que ele foi examinado ou se o exame foi observado na execução. Assuntos selecionados sem evidência continuam pendentes, mesmo com zero chamadas. O relatório agrupa motivos de omissão por caminho. A revisão diferencial examina arquivos removidos pelo conteúdo da base. Conteúdo da base ausente ou acima do limite deixa a cobertura obrigatória incompleta. Uma revisão anterior elegível pode fornecer cobertura para assuntos sem alterações. Um assunto alterado precisa de novo exame e mostra o motivo.

Uma resposta inválida recebe um reparo vinculado ao próprio candidato dentro do orçamento existente. Se o reparo falhar, o diagnóstico do candidato e as demais decisões válidas são preservados. Citações ASVS precisam corresponder a linhas reais da revisão registrada. A revisão distingue alterações no código e nas configurações que tornaram o Quality desatualizado e exibe a execução vinculada antes do consentimento.

A validação pós-correção confirma um reparo quando o mesmo caso identificado falha antes da alteração e passa depois, com um executor compatível. Casos pulados, marcados só como TODO, ausentes ou sem relação com a proposta ficam inconclusivos. Uma proposta que só lê o código aparece como evidência de só leitura do código.
