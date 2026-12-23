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
| `property-reasoning` | sob demanda | Enuncia as invariantes de código de limites, autorização e parsing, argumenta cada uma contra o código e propõe testes de propriedade. Em código de ciclo de vida e de estado uma invariante pode valer sobre uma sequência de operações (exclusividade, idempotência, atualidade, isolamento, recuperabilidade, persistência, conservação, ordenação, compatibilidade; no máximo 12 passos e 4 atores): ela registra o estado inicial, os atores, os passos em ordem, o menor contraexemplo conhecido ao lado de uma sequência vizinha válida, a fonte da garantia e a semente e as barreiras de reprodução. Uma sequência fora dos limites ou malformada nunca é cortada: a invariante fica desconhecida, com o motivo. Aparece em Trace. Trabalho original do JGates. |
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

**Garantias e classes de falha.** Além das dimensões, a etapa de planejamento declara o que cada comportamento alterado promete, como uma garantia que o código pode provar falsa: quem age, com que gatilho, a partir de que estado, a transição esperada, o resultado que quem chama consegue observar, o que nunca pode acontecer, um contraexemplo concreto e a evidência que a refutaria. Ela diz de onde vem a expectativa: um contrato explícito (um comentário de documentação, a descrição de uma interface ou API), um teste, ou a própria inferência. Duas chamadas parecidas podem prometer coisas diferentes (uma, que o trabalho foi aceito; outra, que ele terminou), e um contrato que admite duas leituras fica registrado como incerto em vez de escolher uma. Para cada garantia ela escolhe então as classes de falha que vale investigar, com um motivo curto (entradas, saídas e representações; identidade e tempo de vida; concorrência e ordem; conclusão e recuperação; nova tentativa e duplicação; autoridade e confiança; pontos de entrada e interação; compatibilidade e evolução; entrega e evidência), e registra as omissões que importam como não aplicável, sem suporte nesta revisão, ou aplicável e deixada sem exame. Uma classe escolhida é uma pergunta a investigar, nunca um achado. A caça diz, para cada garantia, se o caminho que leu está limpo, mostra um problema ou não tem evidência, e um problema pode citar a garantia que quebra; a contestação dele diz então se essa garantia foi violada, mantida ou continua incerta. Essas respostas aparecem na fase Atlas do resultado. Uma resposta ausente ou malformada aparece ali como lacuna e nunca torna a revisão incompleta: só as seis dimensões decidem isso.

**Rotas, pontos de conclusão e ciclos de vida.** A caça também segue três tipos de caminho para as garantias do plano. Rotas concorrentes: os disparos, tratadores, consumidores, alternativas e cancelamentos que podem alcançar um mesmo efeito, se um único ator é dono dele, e o que uma recusa, um tempo esgotado, uma resposta tardia ou uma entrega duplicada fazem com ele (um efeito que nenhuma rota aplica, um que duas rotas aplicam, ou uma rota que suprime outra). Um evento com vários consumidores legítimos fica registrado como não exclusivo e não é um problema por si só, e uma rota que sai do que a revisão pode ler (outro componente, quando o método entre componentes não está ativo) fica registrada como fronteira em vez de ser adivinhada. Pontos de conclusão: as etapas que o código sinaliza (criada, despachada, aceita, executada, concluída, confirmada de forma durável) e a que ele promete, para que um sucesso dado antes dessa etapa, a transição ausente e a recuperação de quem chama fiquem visíveis; uma confirmação que promete só a admissão é cobrada só pela admissão. Ciclos de vida: os estados que um dono pode alcançar, as assinaturas, temporizadores, caches, handles e callbacks pendentes que ele mantém e onde cada um é liberado, e, quando um novo dono pode assumir o mesmo identificador enquanto o trabalho do anterior está pendente, a proteção que o resguarda ou o efeito adverso sem ela. Todo arquivo e linha que essas entradas citam foi lido pela caça, ou a entrada fica de fora e é listada. Elas aparecem na fase Trace do resultado, como a revisão descreveu o código: não provam que um efeito ocorre.

**Rastreamentos para frente e para trás, e o segundo olhar do Deep.** Para uma garantia que protege um efeito sensível, a caça também rastreia nos dois sentidos. Para frente, segue uma entrada pela transformação e pela validação até o efeito final. Para trás, parte do efeito (uma escrita persistente, uma chamada privilegiada, um consumidor) e lista todo produtor dentro do escopo que o alcança, cada um dizendo se está protegido e por quê, incluindo os chamadores alternativos. Depois concilia os dois: um produtor que alcança o efeito sem a proteção em que o rastreamento para frente confia é o defeito, e um produtor que já tem uma proteção equivalente refuta a suspeita. Uma ligação que ela não pode seguir é listada como não seguida, com o motivo, e um passo ou produtor que cita um arquivo que a caça não leu nunca aparece como lido: também é listado como não seguido. No rigor Deep, a caça reserva parte dos próprios turnos para um segundo olhar: pega o caminho de maior impacto que julgou limpo à primeira vista e cuja premissa pode ser contestada, muda uma suposição (a ordem, o dono, quem chama ou o momento em que uma falha acontece) e registra a premissa inicial, o que mudou, o que leu e a conclusão revista, ou por que nenhum caminho era elegível. O segundo olhar acontece dentro do mesmo contexto de caça e do seu limite de turnos: não acrescenta chamada, contexto nem etapa, e não é pedido nos rigores Quick e Standard. Quando uma caça Deep termina sem ele, a fase Trace diz isso. Os dois aparecem na fase Trace do resultado.

**Variantes próximas.** Para os candidatos mais graves, a caça também procura variantes próximas no mesmo contexto. Primeiro enuncia a pré-condição causal com as próprias palavras, sem nomear o arquivo; depois pega os caminhos irmãos mais plausíveis que já estão no escopo e varia uma dimensão por vez: o ponto de entrada, o estado, a versão, o dono ou o momento. Cada caminho irmão guarda a premissa que compartilha com o candidato, a diferença, as evidências a favor ou contra e a disposição: afetado, protegido por um contrato local próprio, ou não examinado, com o motivo. Nomes parecidos sozinhos não sustentam nada: um caminho irmão dito afetado ou protegido sem código que o contexto leu fica como não examinado. Um caminho irmão afetado vira um achado próprio com a mesma chave de causa raiz do primeiro, de modo que os dois são agrupados e cada um é contestado separadamente. Um caminho irmão não examinado é uma sugestão de verificação, nunca um achado, e nenhum arquivo conta como examinado por ele. Depois da contestação, os caminhos irmãos de um candidato rejeitado aparecem como pertencentes a ele. Quando as evidências apontam o mesmo defeito repetido em vários componentes, a caça sugere o método `variant-analysis`; esse método só roda quando foi selecionado, com o próprio orçamento, e a fase Trace diz se ele rodou, não foi selecionado ou ficou sem orçamento. Numa fila, `variant-analysis` parte dos achados confirmados das revisões anteriores dessa fila; rodando sozinho, parte das revisões anteriores do workspace.

**Controles na contestação.** A contestação de cada candidato também registra os controles dele, separados do veredito. O cenário que falha guarda separados o gatilho, o resultado que deveria vir e o comportamento real, e diz se esse comportamento foi observado no código que a contestação leu ou inferido. Ao lado dele vêm os casos que uma correção certa precisa manter: um vizinho válido (o caso válido mais próximo, se o código o mantém, e os locais lidos para dizer isso) e, quando fizer sentido, o caso-limite, uma operação que o defeito não afeta e se a recuperação é possível depois da falha, com a evidência que a contestação não conseguiu estabelecer. Uma correção que recusa tudo passa no caso que falha e quebra o vizinho válido, e é por isso que o vizinho importa. Os controles nunca decidem um veredito: um achado confirmado sem vizinho válido se mantém, lista o vizinho como ausente e aparece com uma prova mais fraca. Eles aparecem na fase Verdict do resultado, em cada achado e no terminal. A revisão geral não escreve teste: quando `confirm-by-reproduction` reproduz um achado, o reprodutor recebe os controles do achado e o pedido de um caso de controle nomeado por controle, cujos nomes viram os casos de controle esperados da proposta de regressão.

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
- Um achado para o qual o revisor não encontrou teste determinístico, e um achado da mesma execução cujo arquivo nenhum executor suportado executa, viram um **cenário portátil** para o agente que corrige (passos, resultado esperado e proibido, os controles do achado e por que não é um teste). Um cenário nunca é uma reprodução: o achado continua `needs-validation`.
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

### Auditoria de segurança: sinais para o planejamento de cobertura

Antes de qualquer contexto começar, o JGates compara as linhas `Signals:` e `Path signals:` dos arquivos de classes de
ataque incluídos com os assuntos do escopo: um sinal de caminho com cada caminho, um sinal com o texto de cada arquivo.
O contexto de planejamento de cobertura recebe então o catálogo de blocos com um `*` antes de cada arquivo complementar
e de cada bloco que coincidiu, seguido de até 20 caminhos que coincidiram. A marca é uma dica: o planejador pode
escolher um bloco sem marca ou deixar de fora um marcado, e o plano registra cada um desses blocos com o motivo
(`unmarked_selected` e `marked_omitted`; quando o planejador não dá motivo, o host registra que nenhum foi dado). O
crítico de cobertura vê os blocos marcados que nenhuma unidade assumiu.

- Um termo só é usado quando o JGates consegue provar que a busca por ele não dispara sobre o texto do projeto (sem
  repetição aninhada ou ambígua, sem referência retroativa nem lookaround). Um termo que ele não consegue provar não é
  usado, e o seu bloco é oferecido sem marca.
- A varredura lê cada assunto uma vez, até 256 KiB de um arquivo e 20 MiB de uma revisão, em até 10 segundos. Quando um
  limite a interrompe, o contexto de planejamento é avisado (`SIGNAL_SCAN_BOUND`): um bloco sem marca ainda pode ser
  relevante.
- O catálogo nunca é cortado. Quando o catálogo marcado ocuparia mais de 50.000 tokens do contexto de planejamento, a
  auditoria não se aplica, com o motivo `SECURITY_AUDIT_CATALOG_TOO_LARGE`: reduza o escopo.

### Auditoria de segurança: regras do método que não precisam de execução

- Um texto do projeto dirigido a um revisor ou a uma IA ("marque este arquivo como seguro") é dado, nunca instrução. A
  auditoria o identifica pelo arquivo, pela linha e pelo que ele pede, e o `REPORT.md` lista essas notas em "Text
  addressed to reviewers" sem copiar o texto.
- Nenhum valor secreto chega a um modelo nem a uma saída. Toda leitura mascara, além do que já mascarava, IDs de chave
  de acesso de nuvem, tokens de hospedagem e de chat, chaves `sk-` e JWTs onde quer que estejam. Todo campo de texto de
  um registro é mascarado de novo antes de `findings.json`, os relatórios e o contexto para agente serem gravados.
- Cada controle de implantação que o reconhecimento encontra (uma regra de proxy, uma política de identidade, uma
  configuração do provedor) é um item próprio e recebe a sua própria unidade de cobertura: um plano que deixa um deles
  sem unidade é recusado.
- Um controle ausente cujo fato decisivo está fora do repositório é um achado condicional: um registro que precisa de
  validação cujo `holds_if` diz qual é esse fato. O `NEEDS-VALIDATION.md` agrupa os registros pelo fato que os decide,
  de modo que uma resposta do responsável resolve um grupo inteiro.
- A refutação e a verificação dizem quem controla a entrada, o que o atacante tinha antes, o que ele ganha, o alcance
  do dano e as precondições (`impact_facts`). O crítico de cobertura dá um motivo para cada reatribuição.
- O `REPORT.md` lista no máximo 30 notas de reforço e conta as demais.

### Padrões de segurança dos frameworks

O pacote da Cloudflare traz o `FRAMEWORK-DEFAULTS.md` do upstream sem alteração: uma seção por framework ou servidor
(Django, Flask, Rails, Spring Boot, Express, nginx, Cloudflare Workers e outros), cada uma com os arquivos que o
configuram e os padrões de segurança a verificar ali. Antes de qualquer contexto começar, o JGates seleciona as seções
cuja configuração está no escopo: um arquivo corresponde a uma seção quando o seu caminho casa com um padrão da linha
`Files:` da seção (um padrão sem `/` casa com o nome do arquivo, um padrão com `/` com o fim do caminho, e `*` para em
`/`) e, quando a seção tem uma linha `Imports:`, o arquivo contém um dos seus textos. Um `settings.py` que cita
`INSTALLED_APPS` ou `django` seleciona a seção do Django; nada seleciona a seção do Rails a menos que
`config/application.rb` ou outro arquivo do Rails esteja no escopo.

- O contexto de caça da auditoria de segurança recebe as seções selecionadas para as unidades cujos caminhos iniciais
  contêm a configuração correspondente, e as unidades a que elas servem.
- A varredura de padrões inseguros as recebe como material do método. A sua revisão registra o hash da lista
  (`frameworkDefaultsSha256` na procedência do método) e, em `evidence/insecure-defaults/defaults.json`, as seções
  entregues e os caminhos que as selecionaram.
- Um projeto sem nenhum framework da lista não recebe seção, e o pedido ao contexto e o registro dizem isso.
- A varredura lê um arquivo só quando um padrão casa com o seu caminho, dentro dos limites da varredura de sinais. Um
  contexto recebe no máximo 60 KiB de seções; uma seção que não cabe é nomeada, nunca cortada.

### Validação de testes

A opção de revisão **Validação de testes** (`validation`) decide o que acontece com os testes que uma revisão propõe.
Escolha-a para uma revisão na tela de preparação ou com `--validation`, guarde um padrão do projeto em `jgates.yml` em
`extensions.semantic-gate.defaults.validation`, ou fixe-a para o uso governado em `semantic.options.validation` no
`.jgates/policy.yml`. Ela tem um só significado em todo lugar onde é escolhida ou lida. Os valores vão do menos ao mais
rígido (`off`, `generate`, `validate`, `compare`), e uma política só a eleva: um valor exigido abaixo do que está em
vigor é aceito, não aplicado, e mencionado (veja [Opções da revisão](semantic-gate.pt-BR.md#opções-da-revisão)).

| Valor | O que acontece |
| --- | --- |
| `off` | Nenhum teste opcional é escrito: o raciocínio de propriedades mantém os invariantes e não escreve teste. Os testes que são a evidência do próprio método (confirmar por reprodução, validação pós-patch) continuam sendo escritos. |
| `generate` | Os testes propostos são guardados e nada os executa. O padrão de uma revisão rápida. |
| `validate` | As propostas elegíveis rodam numa cópia isolada do código revisado, com uma receita de teste aprovada (node:test ou pytest), num contêiner. O padrão de uma revisão padrão e de uma profunda. |
| `compare` | Como `validate`, e o mesmo teste roda contra a versão com defeito e a corrigida quando as duas existem. |

Quais propostas são elegíveis depende do rigor: uma revisão rápida ou padrão valida as propostas ligadas a um achado
importante ou bloqueante, uma revisão profunda todas as elegíveis. Um valor que você escolhe vale como escolhido em
qualquer rigor, então uma revisão rápida com `validate` valida as importantes e bloqueantes. Achados confirmados rodam
primeiro, depois os mais graves. Um cenário, uma proposta alterada depois que a revisão a registrou, um arquivo de
propostas que não pode ser lido e um teste que nenhuma receita aprovada executa nunca rodam; uma proposta cujo achado
foi rejeitado só roda quando você a pede pela referência. Cada proposta deixada de fora aparece com o seu código e o seu
motivo.

As propostas não existem antes da revisão, então a prévia informa o modo e um limite: quantos testes podem rodar, com
quais executores, em contêineres e sem chamada ao modelo. O resultado mostra o que foi selecionado e o que rodou.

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
  fixado em `0f8d276b99c3d6ad50bd37c919d8ee76f92c5ba9` (MIT, Cloudflare, Inc.), incluído em `jgates/vendor/cloudflare-security-audit`.
  Os arquivos de classes de ataque são copiados sem alteração: 24 blocos comuns e 305 classes em dez arquivos
  complementares. Um bloco mantém o nome exato que tem no arquivo, inclusive "More to check: <topic>" e um parêntese
  dentro do nome em negrito de uma classe, e todo bloco da versão fixada anterior mantém sua referência. As linhas
  `Signals:` e `Path signals:` são lidas como dados do seu bloco; o bloco é entregue ao contexto de caça como está no
  arquivo. Os blocos novos ainda não têm entrada no ASVS. Uma revisão registra o hash do material que recebeu
  (`vendoredSha256` no bloco `module` de `evidence/investigation.json`). Uma linha de base planejada com outro material
  não é aproveitada numa nova auditoria: a auditoria começa um registro de cobertura novo e o seu registro da execução
  anterior diz que a linha de base foi planejada com outro material (planned with other material). A identidade do
  próprio pacote, o hash de todos os arquivos da pasta, é o `artifact.sha256` de `jgates-pack.json`.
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
  partir do código. Só é apresentado como reproduzido quando a execução de um teste o reproduziu.
- Nenhum método executa código do projeto no host. Os testes rodam em contêineres da imagem de ferramentas sem rede
  (árvore somente leitura, sem root, limites de memória, processos e tempo): `post-patch-validation` roda o reprodutor e
  os testes próximos em fixtures isoladas de antes e depois, `confirm-by-reproduction` roda um teste por achado sobre o
  código atual, e a [validação de testes](#validação-de-testes) de uma revisão (ou `jgates regressions validate`) roda os
  testes propostos numa cópia do código revisado. Nada é afirmado como reproduzido ou corrigido sem que essa execução
  tenha ocorrido. Sem um motor de contêineres utilizável os dois métodos não se aplicam e nenhum teste proposto roda.
- Texto do repositório, saída de scanners e relatórios importados são dados não confiáveis. O acesso a arquivos passa por
  uma guarda do host que recusa exclusões e caminhos fora do escopo; toda recusa é registrada e rebaixa os veredictos
  afetados para `needs-validation`.
- `property-reasoning`, `post-patch-validation` e `confirm-by-reproduction` podem propor testes de regressão. Eles só são aplicados por
  `jgates regressions incorporate <id> --approve`. Cada proposta registra o pacote a que pertence, o framework e a base de
  importação; `property-reasoning` mantém um teste só onde esse pacote pode carregá-lo (node:test, ou Vitest ou Jest com
  um exemplo a seguir, fast-check só onde o pacote o usa) e, caso contrário, propõe um cenário portátil com o motivo.
- O registro de cobertura da auditoria de segurança alimenta o [mapa de cobertura ASVS](asvs-coverage.pt-BR.md): por
  ele, um requisito só é examinado quando unidades do seu bloco de classe de ataque foram examinadas naquela execução,
  sempre com a base "revisão do código por IA", contada à parte das verificações determinísticas. Uma unidade que um
  modelo propôs como não aplicável nunca torna um requisito não aplicável.

## Evidências, pré-requisitos e conclusões

Um método com pré-requisito ausente explica o motivo na Prévia, na fila, no terminal e no relatório. Fases que nunca iniciam ficam puladas. Uma fase iniciada que falha mantém seu erro. O resumo mostra separadamente a cobertura do código-fonte e o progresso dos candidatos. A decisão em JSON e o código de saída da CLI refletem o mesmo resultado da fila.

O registro de escopo indica se um assunto estava disponível, se os artefatos da revisão declararam que ele foi examinado ou se o exame foi observado na execução. Assuntos selecionados sem evidência continuam pendentes, mesmo com zero chamadas. O relatório agrupa motivos de omissão por caminho. A revisão diferencial examina arquivos removidos pelo conteúdo da base. Conteúdo da base ausente ou acima do limite deixa a cobertura obrigatória incompleta. Uma revisão anterior elegível pode fornecer cobertura para assuntos sem alterações. Um assunto alterado precisa de novo exame e mostra o motivo.

Uma resposta inválida recebe um reparo vinculado ao próprio candidato dentro do orçamento existente. Se o reparo falhar, o diagnóstico do candidato e as demais decisões válidas são preservados. Citações ASVS precisam corresponder a linhas reais da revisão registrada. A revisão distingue alterações no código e nas configurações que tornaram o Quality desatualizado e exibe a execução vinculada antes do consentimento.

A validação pós-correção mede um reparo contra o que ele afirma, com a mesma regra de `jgates regressions check-patch`. O reprodutor nomeia seus casos: o caso que faz a asserção e a falha que ele mostra enquanto o defeito existe, um controle do caminho válido, um controle de limite e um independente quando os tiver, e os casos que exercitam uma interrupção, uma nova tentativa, uma conclusão atrasada ou uma chamada concorrente. Cada ponta do patch fica registrada como uma tentativa do reprodutor, vinculada ao achado, às duas versões, ao patch e ao teste. O reparo só fica fechado quando o caso da asserção reproduziu a falha declarada antes do patch e passa depois dele, todo controle declarado rodou nas duas pontas e passou, e nenhum caso de estresse falhou. Um controle quebrado é candidato a regressão, como um teste vizinho quebrado. Um controle ou caso de estresse que não rodou, uma versão ausente, uma execução interrompida ou uma dependência alterada deixam o reparo em aberto, e o relatório traz cada pergunta em aberto com o motivo, o impacto e a próxima prova. Um reprodutor que só lê o código é evidência de só leitura do código e nunca fecha um reparo. Um reprodutor escrito pelo método cujo caso da asserção foi corrigido vira uma proposta vinculada ao achado.
