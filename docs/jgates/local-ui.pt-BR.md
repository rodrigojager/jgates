# JGates: a interface local

`jgates ui` abre a interface do JGates só neste computador (`127.0.0.1`; o link de entrada está em [primeiros passos](getting-started.pt-BR.md#a-interface)). Esta página percorre o que aparece ali: a configuração guiada, a escolha do motor de contêineres, as telas de configuração, o editor de YAML, a execução e o resultado. O assistente mostra comandos de terminal para os passos principais. Para outros fluxos, consulte **Ajuda e CLI** ou a ajuda do comando. Muitas operações de edição e consulta também estão disponíveis pelo `jgates api`.

A interface segue o idioma escolhido em Preferências (Português do Brasil ou English). Telas longas vêm agrupadas e recolhidas com contagens, todo controle desativado diz por que está desativado, todo diálogo começa no primeiro campo, e toda tela também funciona com 375 px de largura e só com o teclado.

Durante uma validação, **Acompanhar a execução** aparece à esquerda da branch na barra superior quando você sai da tela de acompanhamento. Quando o resultado fica pronto, **Conferir resultados** abre o relatório da última validação. O atalho some depois que você vê o resultado, inclusive se estiver acompanhando a execução ao vivo.

## Início, Workspace e Ambiente

**Início** mostra o workspace ativo e sugere o próximo passo. O cartão do médico mostra os pré-requisitos que precisam de atenção, e os resultados recentes levam aos relatórios. O seletor permite abrir ou trocar o workspace.

A linha da jornada marca onde o projeto está, a partir do que o Início leu:

- **Preparar o ambiente** enquanto o motor, a imagem de ferramentas ou as dependências não estão prontos.
- **Validar** quando ainda não há validação, quando uma está em andamento, quando a última não terminou (incompleta, inválida, cancelada ou interrompida) ou quando o commit do projeto já não é o que ela analisou.
- **Revisar com IA** quando a última validação foi aprovada e nenhuma revisão por IA veio depois dela.
- **Corrigir e repetir** quando a última validação foi reprovada ou a revisão por IA que veio depois pede ajustes.

Nenhuma etapa fica marcada enquanto esses fatos estão carregando ou não puderam ser lidos, nem quando a última validação e a revisão depois dela aprovaram.

O ambiente está pronto quando o motor, a imagem de ferramentas e as dependências estão. Dados de vulnerabilidades antigos ou ausentes são um aviso, não um pré-requisito em falta: o Início os mostra como "desatualizados" e diz que a validação ainda roda, mas as verificações que usam esses dados terminam incompletas, e eles nunca são o próximo passo sugerido. Quando o ambiente não pode ser lido, o cartão diz isso e oferece tentar de novo; ele não aparece como pronto.

**Projeto > Workspace** tem duas abas. **Componentes** lista os componentes detectados e declarados com evidências e controles para declarar ou corrigir componentes. **Detecção e escopo** ajusta a descoberta e as regras de inclusão e exclusão. Abra **Ambiente** pelo Workspace ou pelo Início para conferir o motor, a imagem de ferramentas, as bases de vulnerabilidades, as dependências e o CodeQL. Os textos nomeiam o motor de contêineres em uso (Docker, Podman ou o executável que você escolheu). Os dados de vulnerabilidades listam cada banco com a idade e o número de dias a partir do qual ele conta como antigo, com **Atualizar agora**. As ações mostram o progresso quando há preparação disponível. No terminal, use `jgates discover`, `jgates status` e `jgates setup`.

## A configuração guiada

Um projeto sem configuração do JGates abre na **Configuração guiada** (a visão geral a mostra até a configuração terminar). Para reabri-la num projeto já configurado, vá a **Projeto > Workspace** e selecione **Refazer a configuração guiada**, escolha em `#/setup` o passo inicial e selecione **Abrir o assistente**. O assistente abre com os valores atuais e mantém o Início disponível. O indicador de passos no topo mostra os seis passos; um passo ainda travado diz o que o libera.

### 1. Docker

O mascote médico examina a máquina (examinando, preciso de você, tudo certo, não consegui examinar) acima de uma lista, **O que o JGates precisa**, com os valores medidos nesta máquina:

| Requisito | Recomendado | O que acontece abaixo disso |
| --- | --- | --- |
| Motor de contêineres | respondendo | nada roda sem ele: instale ou inicie (os comandos aparecem, nada roda sem você) |
| Memória do motor | 8 GB | só um aviso: as verificações maiores podem falhar ou demorar mais |
| Disco livre | 15 GB | só um aviso |
| CPUs | 2 | só um aviso |

**O executável do motor de contêineres** é uma lista: **Docker**, **Podman** ou **Outro executável…** com o caminho. Cada opção diz se o executável foi encontrado no `PATH`; **Testar** confere que ele responde e **Usar este executável** grava a escolha. Ela fica como `containerRuntime` no `preferences.json` da [pasta de dados](data-folder.pt-BR.md) e vale para a interface e para todos os comandos dali em diante. A variável de ambiente `JGATES_CONTAINER_RUNTIME`, quando definida, continua valendo acima da escolha gravada.

O passo confere de novo a cada 3 segundos enquanto a página está aberta, então um Docker iniciado em outra janela aparece na hora.

### 2. Ferramentas

O passo lista o que vai ser baixado, antes de baixar qualquer coisa:

- a **imagem de ferramentas** (`jgates-tools`): a versão, o tamanho do download e o espaço em disco, e as ferramentas que ela traz, cada uma com versão, licença e para que serve;
- os seis **bancos de dados de segurança** (Trivy, OSV, banco de vulnerabilidades do Go, RustSec, Grype, Kubescape): de onde vem cada um, o tamanho aproximado e quais verificações o usam;
- os totais e o espaço livre no disco.

**Baixar as ferramentas do JGates** inicia o download, com progresso, velocidade e tempo restante; ele continua em segundo plano enquanto você segue. Quando tudo está pronto, o passo diz isso e oferece **Continuar**.

### 3. Projeto

Cada componente encontrado pela descoberta é descrito em palavras: onde fica, a linguagem e o framework, o gerenciador de pacotes, a versão da linguagem e o lockfile, com os arquivos que o mostraram (as evidências). Um componente na raiz do projeto é chamado assim. Só o que é ambíguo pede uma escolha, e os gerenciadores oferecidos seguem a linguagem escolhida. **Declarar componente** abre o mesmo diálogo da tela Workspace, com um seletor das pastas do projeto, sem sair do assistente. Quando o projeto tem arquivos de compose, o passo oferece usar os [serviços](services.pt-BR.md) deles.

### 4. Perfil

Escolha **Essencial**, **Equilibrado** ou **Rigoroso** (e qualquer perfil que você criar), cada cartão com quantas verificações rodam neste projeto. A faixa de mascotes de qualidade acompanha a seleção.

O editor de perfil de **Projeto > Regras e configuração** está dentro do passo: as categorias se abrem em capacidades e ferramentas, e cada chave muda as contagens na hora. **Criar perfil a partir deste** pede um nome e uma descrição e o acrescenta aos cartões. Até você confirmar, tudo é gravado num rascunho guardado na pasta de dados, nunca no projeto: **Desfazer as mudanças** descarta o rascunho, e **Ver o arquivo antes de salvar** mostra exatamente o que vai ser gravado. **Salvar e continuar** grava `jgates.yml` e `.jgates/profiles.yml` (numa configuração que já existe, só os arquivos que mudaram).

### 5. Dependências

Uma linha por unidade de instalação: o gerenciador, o lockfile, a linguagem, o que é instalado (pelo lockfile ou pelo manifesto, com os comandos), o volume e onde ele é montado, e a rede usada (só o registry de pacotes, só durante a instalação). O estado vem da última instalação; quando todas as unidades estão prontas, não há nada para apertar.

### 6. Revisão

- **Gate e alvo**: quais verificações executar (qualidade, Semântica ou as duas) e sobre o quê (o workspace inteiro, o último commit, as mudanças da branch em relação a uma base, uma comparação entre duas referências, um pull request ou uma pasta), com listas das branches, tags, commits recentes e pastas do projeto. **Usar como padrão do projeto** guarda a escolha para as próximas validações (em `selection` do `jgates.yml`).
- **O plano por categoria**, nomeado pelo que é verificado.
- **O que não vai rodar**: cada verificação que não vai rodar é um item com a verificação e a ferramenta, o motivo e o que fazer, com um botão que funciona quando há uma ação (preparar, baixar, configurar). Uma verificação que não se aplica a este projeto não tem ação.
- **Preparação**: o que ainda está pendente (imagem de ferramentas, dados de segurança, dependências) aparece à parte, um botão para cada um, e o passo diz exatamente pelo que está esperando.

**Executar a primeira validação** a inicia (ou **Executar assim que estiver pronto** enquanto algo está sendo preparado).

## Regras e configuração

**Projeto > Regras e configuração** abre o editor de perfil e os cartões de Ferramentas, Templates, Execução, Serviços, Dependências, Imagem de extensão, Revisão por IA, Arquitetura, Política de CI, Dados pessoais e Arquivos YAML. **Projeto > Ferramentas** abre o mesmo catálogo de ferramentas diretamente.

### Como os formulários funcionam

Os formulários são derivados dos schemas dos arquivos de configuração, então toda chave tem um controle, e eles mostram o que estiver no arquivo, inclusive chaves escritas à mão (uma chave que o JGates não conhece aparece como campo de texto, nunca escondida). O controle segue o valor: uma chave liga/desliga para sim ou não, opções ou uma lista quando os valores são conhecidos, um número com limites e atalhos (mais "Outro valor..."), uma lista de marcar, um editor de lista, ou um seletor (arquivos e pastas do projeto, branches, tags e commits, serviços e portas do compose, nomes do catálogo) com "Outro..." para digitar. Digitar é a alternativa, não a regra.

- Cada valor mostra de onde vem: o arquivo, a configuração, o perfil, um template, o padrão da ferramenta.
- **Voltar ao herdado** tira a chave do arquivo, e o valor herdado volta a valer.
- **Editar no YAML** abre o editor de YAML no arquivo, naquela chave.
- Cada salvamento grava uma chave e nada mais: comentários, ordem e as outras chaves do arquivo ficam idênticos, byte a byte. Antes de gravar, um diálogo mostra a diferença no arquivo; uma chave liga/desliga salva na hora. Depois de salvar, **Desfazer** volta o arquivo ao que era.
- Um arquivo com uma chave inválida abre mesmo assim: a tela lista o problema com arquivo, chave e linha e um link para o editor de YAML, em vez de ficar em branco.
- Se o arquivo mudou no disco depois que a tela o leu, nada é gravado: a tela avisa e oferece **Recarregar o formulário**.

### Perfil

Os perfis do projeto, as categorias do selecionado e, para cada perfil, o editor do `.jgates/profiles.yml` (**Editar** leva direto a ele). **Criar perfil** pede o nome (o id sai dele) e uma descrição; perfis podem ser duplicados, renomeados, virar o padrão e ser apagados (o perfil padrão não pode ser apagado, e o botão diz por quê). Toda ação mostra que está em andamento e a tela mantém o conteúdo enquanto atualiza. Uma seção edita os seletores de dados pessoais, arquitetura e componentes do perfil, e a categoria **Verificações próprias** lista as suas ferramentas e oferece **Adicionar ferramenta própria**.

### Ferramentas

**Ferramentas em uso neste projeto** lista o que o plano executa, por categoria, com um link para a página de cada ferramenta; as suas instâncias aparecem à parte. O catálogo mostra primeiro as ferramentas deste projeto (pelas linguagens dele), pode mostrar todas, e uma busca ordena pelo nome. Cada cartão diz uma vez de onde a ferramenta vem: incluída na imagem de ferramentas (com versão e licença), sua, ou fornecida pelo projeto. **Adicionar ferramenta** já vem com a linguagem do projeto selecionada e segue para as configurações da nova instância.

Toda página de ferramenta mostra o formulário de configurações dela, também para uma ferramenta que um template traz, além da memória, das CPUs e do limite de tempo que valem, com a origem de cada um. Uma ferramenta que só um template declara, sem entrada própria no `.jgates/tools.yml`, mostra os mesmos limites e o comando dela. Um limite de tempo definido para a própria ferramenta (`timeoutSeconds` na chave dela no `tools.yml`) vale mais que `execution.timeoutSeconds`, e a página diz qual dos dois vale. Uma ferramenta própria pode ser editada nos mesmos seis passos que a criaram e testada com **Testar agora** (veja [suas próprias ferramentas](extension.pt-BR.md)).

### Execução, Dados pessoais, Política, Dependências, Imagem de extensão

- **Execução**: toda chave de `execution:` no `jgates.yml` (limites, idade dos dados, parar na primeira falha, imagem de extensão, confiança em resultados autodeclarados) como controles; as mudanças ficam num rascunho até **Revisar e salvar** mostrar a diferença e gravá-las juntas.
- **Dados pessoais** (`#/tools/builtin-pii`): a tabela de entidades mais o formulário do `.jgates/pii.yml` (severidade, ferramentas, correção, modo do hook).
- **Política** (`#/policy`): o formulário do `.jgates/policy.yml`, criado quando falta; só leitura, com o motivo, quando uma política de CI governa o projeto.
- **Dependências** (`#/config/dependencies`): os gerenciadores de pacotes que o JGates encontrou e o formulário do `.jgates/dependencies.yml` (registries privados dão o nome do segredo, nunca o token).
- **Imagem de extensão** (`#/config/image`): o Dockerfile da sua imagem de extensão, se ela está pronta ou desatualizada (com a causa) e **Reconstruir**.

#### Limites de execução

`execution.budgets.totalSeconds` define um prazo a partir da primeira fase de execução. Ao atingir o prazo, as verificações em andamento param, as pendentes são bloqueadas e a validação fica incompleta. O limite separado de `execution.timeoutSeconds` por verificação tem padrão de 1.800 segundos. `execution.failFast` atua como `--fail-fast`. Os resultados mostram onde a validação parou e quais verificações foram puladas. Você pode definir `execution.dataMaxAgeDays` e `coverage.minimum`, inclusive um mínimo por componente. Sem mínimo de cobertura explícito, o pytest usa o `fail_under` do componente quando configurado.

`execution.budgets.memoryMegabytes` e `execution.budgets.processes` limitam cada contêiner que o JGates inicia. O plano e o resultado identificam verificações sem contêiner separado e serviços cujos limites vêm do arquivo Compose do projeto. `execution.budgets.logMegabytes` limita em MiB os logs capturados ao longo da validação. Logs truncados exibem um aviso e os adaptadores continuam recebendo a saída necessária para determinar os resultados.

### Templates, Arquitetura e Serviços

- **Templates**: **Criar template** é um passo a passo: o que ele verifica (a capacidade, escolhida pelo nome), onde se aplica (linguagens e frameworks, um de cada vez), o comando (um executável mais uma lista de argumentos) e uma revisão com a diferença de cada arquivo. Templates do projeto podem ser editados e apagados; um arquivo de template que o `jgates.yml` não usa aparece como **Fora do jgates.yml**, com **Usar neste projeto**.
- **Arquitetura**: **Criar regras de arquitetura** ou **Editar camadas e regras** abre um passo a passo que propõe camadas a partir das pastas do projeto e regras a partir das camadas, depois mostra a diferença; salvar muda só o que mudou, então comentários e regras escritas à mão ficam.
- **Serviços**: os arquivos de compose, os papéis dos serviços, o alvo e a revisão são passos do mesmo passo a passo (veja [serviços](services.pt-BR.md)).

## O editor de YAML

**Arquivos YAML** (`#/config/yaml`) edita o texto do `jgates.yml` e dos arquivos de `.jgates`. Um link de qualquer tela (**Editar no YAML**) abre o arquivo com o cursor na chave; uma chave que ainda não está no arquivo põe o cursor na seção mais próxima.

- A estrutura é conferida enquanto você digita: sintaxe, schema e referências, com marcas no editor e uma lista de problemas, cada um com o arquivo, a chave e a linha (**Ir para a linha**). As mensagens são em palavras simples (um padrão permitido, um limite, as formas que um valor pode ter).
- **Salvar** fica desativado enquanto há problemas; **Salvar mesmo assim** grava o texto sabendo que o plano não vai ser aprovável até a correção.
- Um arquivo de configuração que ainda não existe (arquitetura, dados pessoais, dependências, política) aparece como **Não criado**, com **Criar**: ele começa de um modelo válido.
- Se o arquivo mudou no disco depois que você o abriu, salvar é recusado até você olhar a versão atual: nada é sobrescrito.

## Nova validação e plano

Abra **Validar > Nova validação**. Em **O que validar**, escolha os gates, o alvo e o perfil. Personalize as verificações para esta execução ou salve as escolhas como perfil ou padrão do projeto quando a tela oferecer essas ações. **Plano** mostra o que vai rodar, os bloqueios, as ações de preparação e as dispensas. Use o comando mostrado no plano para repetir a seleção no terminal, ou use `jgates plan` para inspecioná-la e `jgates run` para validar.

## Histórico e sequências

**Validar > Histórico** permite filtrar os resultados, abrir uma execução ou comparar duas selecionadas. Uma validação que faz parte de uma sequência traz a marca **Sequência de gates** (**Sequência esperando você** enquanto ela espera o avanço), que abre a tela da sequência; o resultado e a tela de execução dessa validação também levam a ela. Ali você também pode definir ou limpar a linha de base e preservar ou deixar de preservar execuções. No terminal, consulte `jgates help history` e `jgates help baseline`.

Quando uma validação pede os dois gates, a tela da sequência mostra as duas execuções, a decisão da transição e os links de cada uma. A revisão por IA só começa após uma validação aprovada, completa, atual e sem redução. Se o avanço manual foi selecionado, avance pela tela da sequência ou use `jgates run --advance <seq_id>`. A tela também permite cancelar uma sequência ativa. Cada execução mantém o próprio resultado.

O Histórico compara execuções encerradas. Uma execução incompleta na revisão final oferece evidência insuficiente para classificar um achado ausente como resolvido. A comparação informa se a proveniência registrada coincide, diverge ou é desconhecida e distingue uma lista de verificações indisponível de uma lista registrada como vazia. Por padrão, os filtros de achados combinam com a mesma ocorrência. Escolha **Qualquer achado** para permitir que ocorrências diferentes da execução atendam a filtros diferentes.

## Executar e ler o resultado

A tela da execução mostra as cinco fases (sincronização, dependências, serviços, verificações, desligar os serviços), cada uma com o log fechado até você abrir, e as verificações uma vez, conforme terminam. Quando a execução termina, o estado dela diz a decisão (uma execução reprovada nunca aparece só como "concluída") e **Abrir o resultado** leva a ele. O resultado também se abre pelo Histórico (`#/validations`) e pela visão geral, cujo próximo passo depois de uma execução é o resultado.

A tela do resultado:

- um cartão por verificação, com ícone e palavra próprios para cada estado: passou, falhou, incompleta, bloqueada, não se aplica, desligada; com a ferramenta, a duração e o número de achados;
- um cartão por achado: severidade, ferramenta, regra, mensagem, a correção quando a ferramenta dá uma, e o `arquivo:linha`;
- **Dispensar** em cada achado que pode ser dispensado: pede um motivo e uma data final, mostra antes a entrada exata e só então a grava no `.jgates/waivers.json` do projeto. Uma dispensa aponta para uma ocorrência do achado;
- as dispensas do projeto, listadas na revisão do plano: cada uma com o motivo, a data final e o estado (vigente, vencida ou desatualizada), e um jeito de removê-la. Uma dispensa vencida, ou que não casa mais com o código de forma segura (desatualizada), não vale;
- uma execução que passa com dispensas diz "aprovado com N dispensas" e lista os achados que elas cobrem;
- filtros por severidade, ferramenta, categoria e componente;
- **Exportar JSON**, **Exportar SARIF** e **Copiar para o agente** (um resumo seguro para colar num agente; nada é enviado);
- com o que a execução rodou (versão do JGates, imagem de ferramentas, idade dos dados de segurança, chaves das dependências, serviços).

O relatório de uma revisão por IA (`#/semantic/results/<execução>`) tem ações próprias: cada achado `needs-validation` de um método que lê o código tem **Tentar reproduzir**, e a lista tem **Tentar reproduzir todos (N)**. Antes, uma confirmação mostra quantos achados serão tentados, o máximo de chamadas ao modelo que pode gastar e que roda os testes do projeto em um contêiner sem rede; nada começa antes de **Confirmar e iniciar**. Depois, o achado mostra **Confirmado por execução**, com um link para a execução da reprodução e o teste com a saída mascarada, ou **Reprodução tentada** com o motivo, ainda precisando de validação. A ação fica desabilitada, com o motivo, quando nenhum executor de testes aceito roda o arquivo do achado, quando não há motor de contêineres pronto ou quando as dependências não estão preparadas (com **Preparar dependências**). Veja [o gate semântico](semantic-gate.pt-BR.md#tentar-reproduzir-um-achado).

Uma verificação que não pode rodar diz por quê e o que fazer (veja os [códigos de motivo](troubleshooting.pt-BR.md#códigos-de-motivo)). O teste de mutação, por exemplo, não se aplica enquanto os testes do próprio projeto falham, e roda quando eles passam.

Os logs abrem em páginas UTF-8 com valores sensíveis mascarados. O Resultado e o Histórico usam a atribuição de componentes salva com a execução ou com seu plano congelado. Atribuições reconstruídas para execuções antigas são identificadas. O SARIF usa os estados nativos da linha de base quando a comparação classifica todos os achados exportados. A data final de uma dispensa é uma data de calendário em UTC. Datas inválidas em registros antigos aparecem como vencidas, com um diagnóstico.

## Revisões por IA e ASVS

Use **Revisar com IA > Nova revisão** para escolher o provedor, o escopo e os métodos e ver a prévia. **Revisar com IA > Histórico** abre revisões e relatórios anteriores. **Revisar com IA > Provedores e chaves** gerencia padrões e conexões do usuário. Veja [como configurar a revisão por IA](semantic-gate.pt-BR.md). **Validar > Cobertura ASVS** mostra as evidências coletadas para cada requisito. Veja [o guia de cobertura ASVS](asvs-coverage.pt-BR.md).

### Instruções dos métodos de revisão

**Revisar com IA > Instruções** mostra o que cada método de revisão recebe como instrução e deixa você mudar isso para o projeto sem editar arquivos à mão. Escolha um método à esquerda; as partes dele aparecem na ordem em que a revisão as usa: o objetivo, os critérios (a revisão geral tem), cada etapa e as instruções extras do método. **Todos os métodos** guarda um texto só, que todas as etapas de todos os métodos recebem. Cada parte diz se usa o texto padrão ou se está personalizada.

Abra uma parte para ler o texto padrão e escrever o seu. Numa etapa, escolha entre **Acrescentar depois do padrão** e **Substituir o padrão**; os dois podem existir ao mesmo tempo. Instruções extras são sempre acrescentadas. **Salvar** grava o arquivo, **Descartar alterações** joga fora o que você digitou e **Restaurar o padrão** apaga o arquivo depois de uma confirmação. O que você digitou e não salvou continua lá enquanto você troca de parte e de método, e se perde quando você sai da tela.

O formato da resposta de cada etapa e os limites de segurança não podem ser mudados, porque o JGates confere cada resposta contra esse formato e depende desses limites para manter a revisão segura. Um texto que o servidor recusa não é salvo, e o motivo aparece ao lado da parte. Um arquivo com problema aparece no topo da tela e bloqueia todas as revisões por IA até você corrigir o texto, restaurar o padrão ou apagar o arquivo. Um arquivo que mudou no disco depois que a tela o leu nunca é sobrescrito. Cada resultado registra quais partes foram personalizadas.

Os arquivos ficam em `.jgates/ai-review/` e foram feitos para ser versionados junto com o projeto. No modo governado a tela é somente leitura. A prévia de uma nova revisão diz quais métodos têm instruções personalizadas e leva a esta tela. Veja [Personalizar o que a IA verifica](semantic-methods.pt-BR.md#personalizar-o-que-a-ia-verifica) para os arquivos e as regras deles.

## Preferências, Armazenamento e Sobre

**Preferências** define o idioma e o tema da interface para este usuário. Ali, abra **Armazenamento** para consultar o uso e a retenção, religar um workspace ou ver a prévia da limpeza. Veja [armazenamento e limpeza](storage.pt-BR.md). **Sobre** mostra a versão, o modo e a documentação e permite procurar atualizações. Entre os comandos de terminal estão `jgates gc --dry-run` e `jgates update --check`.

## Ajuda e CLI

**Ajuda e CLI** reúne comandos para copiar e respostas sobre perfis, cache, dispensas, ASVS e modo governado. Rode `jgates help` para listar comandos ou `jgates <command> --help` para ver o uso e as opções de um comando.

## Mascotes

O médico acompanha o estado da máquina (passo 1 do assistente, a tela Ambiente e a visão geral), a faixa de mascotes de qualidade acompanha as categorias de um perfil (passo 4 do assistente, Perfil, Templates, o catálogo de ferramentas), e a revisão por IA tem seis mascotes 3D estáticos, um por fase (veja [mascotes do Semantic](semantic-mascots.pt-BR.md)).
