# Mascotes do Semantic

O gate Semantic tem seis mascotes próprios, um por fase do método de auditoria de segurança da Cloudflare. São modelos 3D
animados da mesma família dos seis mascotes do Quality (vinil acetinado, os olhos, braços e botas da família) com uma
cápsula transparente com um cérebro no alto; os mascotes do Quality nunca mostram trabalho de IA e estes nunca mostram um
domínio do Quality.

Os nomes abaixo são os ids dos mascotes no código e nos registros da execução. As telas nunca os mostram: como na faixa do
Quality, cada mascote tem como título o que faz (a sua fase), com o seu status logo abaixo.

| Mascote | Fase | Etapas que mostra |
|---|---|---|
| Atlas (bússola) | Reconhecimento: mapear o código, suas superfícies e fronteiras de confiança, e planejar a cobertura | `semantic-context`; a etapa de um método que mapeia ou faz a triagem antes da caça (veja a tabela abaixo) |
| Trace (lupa-serpente) | Caça guiada pela cobertura: caçar candidatos e achar as lacunas de cobertura | as etapas de caça, `coverage-pass`; `semantic-review` quando a execução não registrou nenhuma etapa própria |
| Verdict (martelo de juiz) | Validação dos candidatos: tentar refutar cada candidato pelo código-fonte | as etapas que julgam cada candidato em contexto novo |
| Fit (caixa de encaixe) | Saída estruturada: registros no formato do esquema e a conferência do registro de cobertura | nenhuma (feita pelo JGates) |
| Seal (carimbo) | Verificação independente: reconferir os registros finais em contexto novo | as etapas de verificação |
| Folio (prancheta de relatório) | Relatório neutro quanto ao alvo: o relatório legível a partir dos registros verificados | nenhuma (feita pelo JGates) |

Cada etapa pertence a exatamente um mascote, listada pelo id completo, `<módulo>/<etapa>` (`SEMANTIC_STAGE_MASCOTS` em
`jgates/src/core/semantic-mascots/index.ts`). Dois métodos podem dar o mesmo id a trabalhos diferentes: a `triage` da
revisão diferencial explora a mudança (Atlas), a `triage` da análise de variantes julga cada variante (Verdict). O
prefixo do módulo as distingue, e nenhum id de etapa é renomeado.

| Método (módulo) | Atlas | Trace | Verdict | Seal |
|---|---|---|---|---|
| Auditoria de segurança (`security-audit`) | `reconnaissance`, `coverage-planning` | `hunting`, `coverage-critic`, `coverage-pass` | `refutation` | `verification` |
| Revisão geral (`general-review`) | `evidence-planning` | `hunting`, `coverage-pass` | `challenge` | |
| Revisão diferencial (`differential-review`) | `triage` | `analysis`, `coverage-pass` | `challenge` | |
| Entre componentes (`cross-component`) | `boundary-map` | `chain-hunt` | `chain-challenge` | |
| Análise de variantes (`variant-analysis`) | `root-cause` | `sweep` | `triage` | |
| Raciocínio por propriedades (`property-reasoning`) | | `invariants` | `falsify` | |
| Confirmação por reprodução (`confirm-by-reproduction`), validação pós-correção (`post-patch-validation`) | | `reproducer` | `assessment` | |
| Padrões inseguros (`insecure-defaults`) | `recon` | `sweep`, `coverage-pass` | | `verify` |
| Avaliação da cadeia de suprimentos (`supply-chain-assessment`) | | `interpret` | | `verify` |
| Revisão ASVS (`asvs-review`) | | `requirement-review` | `requirement-validation` | |
| Contexto de implantação das dependências (`dependency-deployment`) | | `deployment-trace` | | `deployment-verification` |
| Investigação limitada do executor (`investigation`) | | `hunt` | `validate` | |

Toda etapa listada tem nome em inglês e em português (`semrun_stage_<módulo>_<etapa>`, senão `semrun_stage_<etapa>`, em
`jgates/src/i18n/semantic-report.*.json`), o mesmo nas telas e no terminal: a faixa, os cartões de fase e o relatório do
terminal nunca mostram o id cru de uma etapa de um método embutido. Uma etapa nova de um módulo é listada em
`SEMANTIC_STAGE_MASCOTS`, recebe nome nos dois catálogos e entra neste documento nas duas línguas na mesma mudança;
`jgates/tests/semantic-stage-listing.test.js` falha com uma etapa sem mascote ou sem nome.

## De onde vem o agrupamento

- **Auditoria de segurança da Cloudflare** (fluxo fixado em `jgates/vendor/cloudflare-security-audit/prompts`): os seis
  mascotes são as suas seis fases. O reconhecimento e o plano de cobertura (a síntese da fase 1) são o Atlas; a onda de
  caça e o seu crítico de cobertura são a fase 2, o Trace; a refutação por candidato é a fase 3, o Verdict; a verificação
  reconfere cada registro mantido em contexto novo, fase 5, o Seal. As fases 4 (saída estruturada) e 6 (relatório) são
  código do JGates (ele valida e grava os registros e depois gera os relatórios), então o Fit e o Folio não têm etapa de
  modelo.
- **Revisão geral** (as etapas do módulo dela, `jgates/src/core/semantic-modules/general-review`):
  `evidence-planning` lê os assuntos e planeja o que cada dimensão precisa examinar (Atlas), `hunting` testa as
  hipóteses planejadas contra o código e reporta candidatos e `coverage-pass` lê o que ficou sem ler (Trace), e
  `challenge` julga cada candidato em contexto novo (Verdict). Ela não tem verificação independente.
- **Os outros métodos** seguem a mesma divisão: a etapa que mapeia ou faz a triagem antes da caça é o Atlas, a etapa que
  caça, varre, interpreta ou escreve o teste de reprodução é o Trace, a etapa que contesta, tenta refutar ou avalia cada
  candidato em contexto novo é o Verdict, e uma etapa que reconfere os registros decididos em contexto novo é o Seal.
- **Toda execução** começa pela etapa que prepara o escopo, `semantic-context` (Atlas). As etapas do método ocupam o
  lugar da etapa de revisão, `semantic-review`, que vai para o Trace quando a execução não registrou nenhuma etapa
  própria.
- Nenhum mascote é deduzido do nome de uma etapa. Um id de etapa que não está na lista não pertence a nenhum mascote:
  não aparece sob nenhum, e o Fit e o Folio não ficam como concluídos enquanto a execução tiver um. Nenhuma etapa
  embutida tem um id assim.
- Execuções guardadas com os quatro primeiros mascotes (`scout`, `tracker`, `challenger`, `verifier`) continuam legíveis:
  esses ids viram Atlas, Trace, Verdict e Seal.
- O resumo de uma revisão inacabada lê o mascote da etapa em que o orçamento acabou, com o seu módulo: orçamento gasto
  numa etapa do Verdict ou do Seal deixa trabalho de confirmação inacabado.

## Estados

Aguardando, trabalhando, concluído, incompleto, falhou e cancelado. Embaixo de cada mascote o estado aparece escrito com o
mesmo ícone e a mesma cor de um status do Quality (aguardando: ampulheta, em âmbar; trabalhando: uma seta que gira;
concluído: um visto, em verde; falhou: um alerta, em vermelho; incompleto: informação; cancelado: parar), então nem a cor
nem o movimento são o único sinal.

- `concluído` exige todas as etapas do mascote completas. Etapa ausente, orçamento esgotado ou etapa não executada mostram
  `incompleto`; etapa inválida, com tempo esgotado ou com erro mostra `falhou`.
- Uma fase sem etapa própria aguarda enquanto a execução roda. Quando a execução para, uma fase de modelo sem etapa não
  faz parte deste método (como a verificação numa revisão geral): o cartão dela continua, diz "Não faz parte deste
  método" no tom neutro, e a fase fica fora da contagem "N de M revisões" do relatório final em vez de baixá-la. O Fit e
  o Folio, feitos pelo JGates depois das etapas de modelo, ficam `concluído` quando todas as etapas da execução
  terminaram e `incompleto` se não.
- Uma execução cancelada ou não executada mantém o seu estado em todos os mascotes, inclusive numa fase que o método não
  tem.
- Uma execução que não está mais rodando nunca deixa um mascote aguardando ou trabalhando.
- Uma execução cancelada nunca mostra um mascote como concluído: etapas que terminaram antes do cancelamento mostram
  `incompleto` (a evidência é mantida, a execução não está completa) e as demais mostram `cancelado`.

## Desenho, acessibilidade e temas

Cada mascote é uma vista em três quartos com a iluminação do estudo, desenhada por um único contexto WebGL compartilhado
na tela (canvas) do próprio mascote. Um mascote que aparece pela primeira vez mostra o seu estado como ele é; quando o
estado muda, ele faz a reação do novo estado por alguns segundos e depois fica numa pose que depende só do estado. Só
"trabalhando" continua em movimento (e o Atlas depois de uma falha, cuja agulha nunca para), e quadros são desenhados só
enquanto algo se move (um mascote parado é redesenhado a partir de uma cópia). O movimento segue o dos mascotes do
Quality: fases com aceleração e desaceleração e molas amortecidas, um pequeno salto e olhos em arco no sucesso, um recuo
e sobrancelhas preocupadas na falha, uma inclinação e um olho meio fechado na dúvida. Os braços são mangueiras
(rubber hose), como nos desenhos de onde a família vem: uma mangueira de espessura uniforme que chega à mão num único
arco e nunca mostra cotovelo, terminando numa luva simples na cor do corpo. Em repouso pendem ao lado do corpo; uma mão
à frente do corpo é alcançada contornando o corpo, nunca através dele.

| Mascote | Trabalhando | Concluído | Incompleto | Falhou |
|---|---|---|---|---|
| Atlas | procura o norte: a agulha (metade vermelha para o norte, metade clara para o sul, sobre a rosa fixa) oscila para um lado e para o outro, no máximo 20 graus, cada vez com um ângulo e uma duração e um pequeno tremor ao parar | a agulha volta ao norte | a agulha hesita e para fora do norte | a agulha gira sem parar como uma bússola assombrada, ora disparando, ora quase parando |
| Trace | caça: a lente serpenteia num rastro, dá o bote num achado e o chocalho vibra | um aceno, um brilho na lente, uma sacudida do chocalho | a cabeça pende de lado: perdeu o rastro | recua e deixa a cabeça cair |
| Verdict | segura uma balança: o candidato (um cubo) a faz tombar, a evidência (outro cubo) a traz de volta, e ela para nivelada | salta, desce como um martelo de juiz até a face inteira da cabeça ficar chapada na base, e fica apoiado nela | um prato continua embaixo, só com o candidato | a balança sacode e fica pendurada para um lado, vazia |
| Fit | pega uma massa sem forma (cada uma virada de um jeito), modela em três batidas no formato de um encaixe e a assenta; três registros, depois o próximo lote | todo encaixe tem o seu registro | um registro encaixado e outro pela metade | o registro quadrado emperra no encaixe triangular |
| Seal | carimba uma marca de aprovado depois da outra ao longo do recibo | três marcas em fila | paira sobre um recibo com uma marca | a marca que deixa é um X vermelho |
| Folio | escreve as duas linhas do relatório com um lápis da sua cor e levanta as barras do gráfico | o relatório inteiro, as barras comemoram | um relatório que para na metade | o gráfico desaba |

Enquanto o mascote trabalha, correntes correm pelas trilhas do cérebro na cápsula, cada trilha na sua velocidade e
algumas no sentido contrário, num relógio que todos os mascotes compartilham; o cérebro fica aceso depois de concluir, e
dá três faíscas lentas e apaga numa falha. Um mascote aguardando fica esmaecido e só respira enquanto outro trabalha; um
cancelado se acomoda e descansa. "Trabalhando" também faz o ícone do status girar em pulsos. Com `prefers-reduced-motion` nada se move: cada
estado mostra a sua pose parada (em "trabalhando", um momento da ação).

Dois mascotes têm uma segunda versão guardada para comparação (`variants` em
`jgates/ui/src/mascots/semantic/catalog.js`; o primeiro nome é o que aparece): o Verdict pesando com as palmas e
saltando para bater na base em vez de segurar uma balança, e o Seal com braços em vez de sem.

Onde não há WebGL, cada mascote mostra a sua imagem pré-renderizada, parada
(`jgates/ui/src/mascots/semantic/fallback/`, gerada a partir dos mesmos modelos por
`node jgates/scripts/render-semantic-mascots.mjs`) com o mesmo rótulo e o mesmo status. As imagens têm fundo transparente,
então os temas claro e escuro usam o mesmo desenho.

Todo mascote tem `role="img"` e um rótulo acessível com a fase e o estado, em inglês e português.
