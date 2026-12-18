# Middleware Bling API v3 + Braspress

Middleware Node.js CommonJS para OAuth Bling, comparação de cotações Braspress/Azul e tracking Braspress.

O funcionário consulta uma venda na interface web, compara preços e prazos e decide manualmente qual frete utilizar. O comparador não atualiza o valor nem o transportador no pedido do Bling. Webhooks de pedido não iniciam cotações automaticamente. Um cron leve reconcilia o tracking. SQLite mantém tokens, fila, histórico de cotações e envios após reinicializações.

## Requisitos e configuração

- Node.js 20+ ou Docker Compose; aplicativo Bling com escopos, callback e webhook de Pedido de Venda.
- Credenciais das transportadoras que serão usadas; HTTPS público em produção.
- Configure o arquivo .env existente sem compartilhar credenciais.
- Cadastre BLING_REDIRECT_URI no aplicativo Bling. Inicie com npm start ou docker compose up --build -d.
- Acesse /auth/bling para autorizar e cadastre https://seu-dominio/webhooks/bling no app Bling.

Braspress usa Basic Auth. A API oficial descreve POST /v1/cotacao/calcular/json e tracking v3 por NF ou número de pedido. A cotação requer CNPJ remetente/destinatário, modal, tipo de frete, CEPs, valor, peso, volumes e cubagem.

## Rotas e operação

- GET /healthz: saúde do processo.
- GET /api/transportadoras: lista as transportadoras configuradas e suas modalidades disponíveis (sessão web obrigatória).
- GET /auth/bling: inicia OAuth com state aleatório de uso único.
- GET /oauth/bling/callback: valida state e troca o código.
- POST /webhooks/bling: valida X-Bling-Signature-256 por HMAC-SHA256 sobre o corpo bruto e responde 202. Eventos de pedido são registrados sem iniciar uma cotação.
- POST /api/orders/:id/quote: consulta Bling e Braspress imediatamente, retorna preço/prazo e grava uma cotação pendente por 30 minutos. Requer Authorization: Bearer <INTERNAL_API_KEY>.
- POST /api/orders/by-number/:number/quote: localiza a venda pelo número visível usando a listagem do Bling, resolve o ID interno e solicita explicitamente uma cotação Braspress mesmo sem logística nativa Braspress configurada. Recusa pedido cancelado ou associado a outra transportadora reconhecida. Requer o mesmo token interno.

### Fluxo do comparador

1. Configure `WEB_USER`, `WEB_PASSWORD` e `WEB_SESSION_SECRET` no `.env`; o usuário entra pela página `/`.
2. Digite o número visível ou o ID interno do pedido e clique em “Cotar fretes”.
3. Compare transportadora, modal, preço, prazo e protocolo. A equipe usa essa informação para decidir e registra o frete manualmente conforme o processo da empresa.

Os jobs de tracking usam SQLite, retomada após reinício, rate limit e backoff exponencial com tentativas limitadas. O webhook de pedidos é autenticado, mas não inicia cotações.

O registro de adaptadores está em `src/carriers/index.js`. O tracking atual continua sendo Braspress. Cotações usam adaptadores próprios e só aparecem na tela quando as credenciais necessárias estão configuradas. Peso, CEP e dimensões vêm do Bling; os dados são validados, sem dimensões inventadas.

O tracking consulta primeiro a NF-e Bling e só usa número de pedido se BRASPRESS_TRACKING_ORDER_FALLBACK=true. A data de emissão da NF-e é guardada no SQLite; TRACKING_CRON só enfileira registros dentro de BRASPRESS_TRACKING_MAX_AGE_DAYS (padrão 90). Frete CIF usa BRASPRESS_TRACKING_CNPJ, com padrão 27119590000122. Frete FOB usa CPF/CNPJ do contato do pedido.

Quando há conhecimento, o código AWB, status, previsão, entrega e ocorrências são enviados ao objeto logístico do Bling por POST (criação) ou PUT (atualização), conforme o ID persistido. O status pode ser mapeado por BLING_LOGISTICS_STATUS_DELIVERED e BLING_LOGISTICS_STATUS_IN_TRANSIT. BRASPRESS_TRACKING_URL é opcional. Confirme o schema do objeto logístico e os valores de situação permitidos na conta antes de produção.

SQLite opera em WAL e grava em ./data/database.sqlite. Docker usa volume persistente em /app/data. O desenho é para uma instância principal; para escalar entre hosts, use fila e lock distribuídos. ALERT_WEBHOOK_URL suporta webhook Discord ou Telegram sendMessage com TELEGRAM_CHAT_ID.

## Referências oficiais

- Bling OAuth/API: https://developer.bling.com.br/aplicativos e https://developer.bling.com.br/referencia
- Webhooks Bling: https://developer.bling.com.br/webhooks
- API Braspress: https://api.braspress.com/home

## Comparador web de cotações

A interface autenticada fica na raiz do serviço (`/`). O usuário definido por `WEB_USER` (valor inicial local: `operacao`) e a senha em `WEB_PASSWORD` protegem a página e as rotas do comparador. `WEB_SESSION_SECRET` assina cookies de sessão; o valor local foi criado no `.env` e não deve ser compartilhado. Defina uma senha forte para `WEB_PASSWORD` antes de disponibilizar a página à equipe e reinicie o container após editar o `.env`.

O formulário aceita o número visível ou o ID interno do pedido. O serviço tenta consultar pelo ID e, quando não encontra, resolve o número visível usando a listagem do Bling. Depois carrega o contato e os produtos, valida CEP/documento, peso, dimensões e valores, converte dimensões cadastradas em centímetros para metros e salva o resumo da cotação no SQLite.

- `POST /api/cotacoes` com `{ "pedido": "8540", "transportadoras": { "braspress": ["RODOVIARIO"], "azul": ["AEREO"] } }`: consulta os dados no Bling e cota em paralelo as transportadoras e modalidades selecionadas. O campo `transportadoras` é opcional; se omitido, consulta todas as opções configuradas.
- Cada cotação recebe protocolo interno `COT-YYYYMMDD-XXXX`, salvo com o resumo do pedido e as opções retornadas por cada serviço.
- `GET /api/cotacoes`: histórico recente; aceita `?limit=1..100`.
- `GET /api/cotacoes/:protocolo`: consulta uma cotação salva e suas opções.
- O comparador não oferece rota nem ação para aplicar frete ou transportadora no pedido. A decisão e a atualização ficam com a equipe no processo do Bling.

O `.env` usa `BRASPRESS_MODALS=R` por padrão. Pode-se informar `R,A` para disponibilizar as cotações rodoviária e aérea à Braspress; `R` e `A` são os códigos documentados pela API. A Braspress não documenta modal fluvial; ela só aparecerá para uma futura transportadora que ofereça esse modal.

Para testar a Azul, defina `AZUL_AMBIENTE=homologacao`, preencha `AZUL_HOMOLOG_EMAIL`, `AZUL_HOMOLOG_SENHA` e `AZUL_CEP_ORIGEM` com os dados de homologação. A URL de homologação deve ser `https://hmg.onlineapp.com.br/EDIv2_API_INTEGRACAO_Toolkit`; a coleção Postman da Azul usa esse host e prefixo. `AZUL_API_BASE_URL` permite sobrescrever essa URL. O seletor aceita `homologacao` ou `producao`; as credenciais ficam separadas em `AZUL_PRODUCAO_EMAIL` e `AZUL_PRODUCAO_SENHA`. A cotação envia `PesoCubado` calculado com o divisor configurável `AZUL_PESO_CUBADO_DIVISOR` (padrão 6000), além de `SiglaServico` (opcional, em branco se não definida), campos presentes na coleção Postman. Confirme com a Azul se o divisor corresponde ao contrato de vocês antes de produção. A autenticação chama `POST /api/Autenticacao/AutenticarUsuario`; a cotação chama `POST /api/Cotacao/Enviar`. O adaptador envia dimensões em centímetros nos itens e o token no corpo. O tipo de entrega padrão é domicílio; para retirada no aeroporto, configure `AZUL_TIPO_ENTREGA=AEROPORTO` e `AZUL_BASE_DESTINO` com a unidade retornada por `LocalizarUnidades`. `AZUL_COLETA` e `AZUL_TAXA_COLETA` controlam os campos de coleta. A resposta fornece serviços como AMANHA/STANDARD, `Total`, `Prazo` e `ID_Cotacao`. O modal da Azul é aéreo; domicílio/aeroporto é tipo de entrega, não modal. O adaptador de cotação não ativa tracking Azul.

Para acrescentar uma transportadora, crie um adaptador em `src/carriers/`, implemente `supportedQuoteModals()` e `quoteOptions(input, modais)` com opções normalizadas (`transportadora`, `servico`, `modal`, `valorFrete`, `prazoDias`, `protocoloTransportadora` e `raw`), e registre-o em `src/carriers/index.js` com `isConfigured()` e `quoteEnabled: true`. O serviço principal não precisa conhecer os detalhes HTTP da nova transportadora.

## Rodonaves em produção

Preencha o bloco Rodonaves no arquivo local .env:

- RODONAVES_PRODUCAO_USUARIO: usuário de API fornecido pela Rodonaves.
- RODONAVES_PRODUCAO_SENHA: senha de API fornecida pela Rodonaves.
- RODONAVES_CEP_ORIGEM: CEP do local de saída, com 8 dígitos.
- RODONAVES_DOCUMENTO_CONTRATANTE: opcional quando BRASPRESS_CNPJ_REMETENTE já contém o CNPJ contratante.
- RODONAVES_CONTATO_NOME: opcional quando o nome do cliente estiver no pedido do Bling.
- RODONAVES_CONTATO_TELEFONE: opcional quando o telefone estiver no contato/endereço do pedido do Bling.

Após preencher todos os campos, execute docker compose up -d --build --force-recreate na pasta INTEGRACAO-BLING e recarregue a página. A opção Rodonaves / Rodoviário passa a aparecer no seletor já existente. As permissões de API para cotação e consulta de CEP precisam estar liberadas pela transportadora.

O adaptador obtém tokens separados em https://dne-api.rte.com.br/token e https://quotation-apigateway.rte.com.br/token, reutiliza a validade informada e renova uma vez ao receber HTTP 401. Consulta as cidades por /api/cities/byzipcode e usa o Id devolvido em /api/v1/gera-cotacao. Cada solicitação gera uma cotação no sistema da Rodonaves. O protocolo retornado aparece no card, junto ao preço e ao prazo quando disponível; o protocolo COT continua identificando a comparação completa.

As dimensões normalizadas em metros pelo comparador usam BLING_DIMENSION_UNIT=cm para cadastros do Bling em centímetros. Cada adaptador converte essa medida para a unidade da sua API. A Braspress recebe a cubagem no formato próprio dela, enquanto Rodonaves e Azul recebem suas próprias estruturas em centímetros. O peso é enviado em kg, e a quantidade de cada item determina AmountPackages. O adaptador aceita Value/ProtocolNumber e FreightValue/ProtocolId. Campos ausentes ou respostas inválidas produzem uma opção com erro, preservando as demais transportadoras no comparador.

Validação local: npm ci --ignore-scripts e npm test executam testes do adaptador com transporte HTTP simulado. Esses testes não validam permissões, tabela comercial nem preços reais da conta. A instalação normal de produção continua seguindo o Dockerfile, que prepara better-sqlite3.

Referências: https://dev.rodonaves.com.br/docs/autentica%C3%A7%C3%A3o, https://dev.rodonaves.com.br/reference/apicitiesbyzipcodeget e https://dev.rodonaves.com.br/reference/apiv1gera-cotacaopost-1.
