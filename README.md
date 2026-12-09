# Middleware Bling API v3 + Braspress

Middleware Node.js CommonJS para OAuth Bling, cotação Braspress sob solicitação explícita, aplicação do frete aprovado no pedido e tracking.

O funcionário solicita a cotação em uma rota interna protegida, confere o valor e aplica a cotação aprovada ao pedido. Webhooks de pedido não iniciam cotações automaticamente; isso evita repetir cotações quando o próprio middleware altera o pedido. Um cron leve reconcilia o tracking. SQLite mantém tokens, fila, cotações pendentes e envios após reinicializações.

## Requisitos e configuração

- Node.js 20+ ou Docker Compose; aplicativo Bling com escopos, callback e webhook de Pedido de Venda.
- Credenciais Braspress e contrato ativo; HTTPS público em produção.
- Configure o arquivo .env existente sem compartilhar credenciais.
- Cadastre BLING_REDIRECT_URI no aplicativo Bling. Inicie com npm start ou docker compose up --build -d.
- Acesse /auth/bling para autorizar e cadastre https://seu-dominio/webhooks/bling no app Bling.

Braspress usa Basic Auth. A API oficial descreve POST /v1/cotacao/calcular/json e tracking v3 por NF ou número de pedido. A cotação requer CNPJ remetente/destinatário, modal, tipo de frete, CEPs, valor, peso, volumes e cubagem.

## Rotas e operação

- GET /healthz: saúde do processo.
- GET /auth/bling: inicia OAuth com state aleatório de uso único.
- GET /oauth/bling/callback: valida state e troca o código.
- POST /webhooks/bling: valida X-Bling-Signature-256 por HMAC-SHA256 sobre o corpo bruto e responde 202. Eventos de pedido são registrados sem iniciar uma cotação.
- POST /api/orders/:id/quote: consulta Bling e Braspress imediatamente, retorna preço/prazo e grava uma cotação pendente por 30 minutos. Requer Authorization: Bearer <INTERNAL_API_KEY>.
- POST /api/orders/:id/quote/:quoteId/apply: aplica ao pedido o valor exato de uma cotação pendente com PATCH /pedidos/vendas/{idPedidoVenda} e inicia o acompanhamento do envio. Requer o mesmo token interno; não aceita preço enviado pelo cliente.
- POST /api/orders/by-number/:number/quote: localiza a venda pelo número visível usando a listagem do Bling, resolve o ID interno e solicita explicitamente uma cotação Braspress mesmo sem logística nativa Braspress configurada. Recusa pedido cancelado ou associado a outra transportadora reconhecida. Requer o mesmo token interno.
- POST /api/orders/by-number/:number/quote/:quoteId/apply: localiza novamente a venda pelo número visível e aplica a cotação Braspress aprovada. Requer o mesmo token interno.
- GET /cotacao: página web protegida para a equipe consultar uma venda, revisar os dados, pedir cotação à Braspress e aprovar a gravação do frete no Bling.

### Página web de cotação

1. Acrescente `WEB_USER`, `WEB_PASSWORD`, `WEB_SESSION_SECRET` e `WEB_COOKIE_SECURE` ao `.env` local. Defina um usuário e uma senha fortes para a equipe. Gere `WEB_SESSION_SECRET` com `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
2. Recrie o container com `docker compose up --build -d` e abra `http://localhost:3000/cotacao`. Em acesso por um endereço HTTPS público, como ngrok, configure `WEB_COOKIE_SECURE=true` no `.env`.
3. Entre com `WEB_USER` e `WEB_PASSWORD`, busque a venda pelo número visível, confira ou complete CEP, CPF/CNPJ, valor, peso e dimensões e solicite a cotação.
4. A página apresenta o preço e o prazo retornados pela Braspress. Só depois de clicar em “Aprovar e lançar frete no Bling” o valor da cotação é enviado ao campo de frete do pedido.

A página não expõe `INTERNAL_API_KEY` nem tokens do Bling no navegador. A sessão expira em oito horas e usa cookie HttpOnly e SameSite Strict, com limite de tentativas de login por endereço IP. A cotação não aparece na tela nativa de modalidades do Bling. O `.env` permanece local; não o envie ao Git.

Se o Bling não permitir ler o contato ou os dados de um produto, a tela mostra um aviso e deixa os campos editáveis. O aplicativo Bling precisa ter permissões de leitura de pedidos e produtos; consultar o contato depende também do escopo de contatos. Os dados enviados à Braspress devem ser conferidos pela equipe antes da aprovação.

### Fluxo de cotação manual

1. Configure INTERNAL_API_KEY no ambiente do middleware e garanta que o aplicativo Bling tenha escopo para consultar e atualizar pedidos de venda.
2. Solicite uma cotação para um pedido válido que esteja associado à Braspress:

   ```http
   POST /api/orders/by-number/8542/quote
   Authorization: Bearer <INTERNAL_API_KEY>
   ```

   A resposta contém quoteId, quote.freight, quote.deliveryEstimate, validade e horário de expiração. A cotação fica pendente por 30 minutos.

3. Confira o valor e o prazo. Para gravar o valor aprovado no campo de frete do pedido:

   ```http
   POST /api/orders/by-number/8542/quote/<quoteId>/apply
   Authorization: Bearer <INTERNAL_API_KEY>
   ```

   O endpoint usa o valor guardado no SQLite para aquela cotação; o corpo da requisição não pode alterar o preço. Se os dados usados na cotação, a logística ou o frete atual do pedido mudarem, solicite outra cotação. Use o número visível da venda; o middleware resolve o ID interno via API do Bling. O endpoint pode ser chamado pelo Postman.

O valor em transporte.frete é aplicado somente após a chamada /apply. Confirme com a empresa se esse campo representa o valor que deve ficar registrado na venda. A cotação não aparece na janela nativa do Bling.

Os jobs de tracking usam SQLite, retomada após reinício, rate limit e backoff exponencial com tentativas limitadas. O webhook de pedidos é autenticado, mas não inicia cotações; solicite-as pela rota interna para que a equipe confira o resultado antes de aplicá-lo.

O registro de adaptadores está em `src/carriers/index.js`. Atualmente pedidos Braspress são reconhecidos pelo nome da logística ou pelo ID configurado em `BLING_LOGISTICS_ID` (aceita lista separada por vírgulas). Pedidos sem transportadora registrada são ignorados. Um adaptador implementa montagem/normalização de cotação, busca e parse de tracking para o contrato comum (`numero`, `status`, `dataEntrega`, `previsaoEntrega`, `ultimaOcorrencia`, `timeline`, `ocorrencias` e `notasFiscais`). Para adicionar a Azul, crie `src/carriers/azul.js`, registre-o com `registerCarrier()` e configure `AZUL_LOGISTICS_IDS` no `.env`; worker e cron continuam iguais. Pedidos cancelados/excluídos são ignorados. CEP e documento vêm do endereço/contato; origem e CNPJ remetente vêm do ambiente. Peso usa peso total do pedido ou todos os pesos de item; dimensões dos produtos são interpretadas em centímetros e convertidas para metros. Dados ausentes ou inválidos são rejeitados, sem dimensões inventadas.

O tracking consulta primeiro a NF-e Bling e só usa número de pedido se BRASPRESS_TRACKING_ORDER_FALLBACK=true. A data de emissão da NF-e é guardada no SQLite; TRACKING_CRON só enfileira registros dentro de BRASPRESS_TRACKING_MAX_AGE_DAYS (padrão 90). Frete CIF usa BRASPRESS_TRACKING_CNPJ, com padrão 27119590000122. Frete FOB usa CPF/CNPJ do contato do pedido.

Quando há conhecimento, o código AWB, status, previsão, entrega e ocorrências são enviados ao objeto logístico do Bling por POST (criação) ou PUT (atualização), conforme o ID persistido. O status pode ser mapeado por BLING_LOGISTICS_STATUS_DELIVERED e BLING_LOGISTICS_STATUS_IN_TRANSIT. BRASPRESS_TRACKING_URL é opcional. Confirme o schema do objeto logístico e os valores de situação permitidos na conta antes de produção.

SQLite opera em WAL e grava em ./data/database.sqlite. Docker usa volume persistente em /app/data. O desenho é para uma instância principal; para escalar entre hosts, use fila e lock distribuídos. ALERT_WEBHOOK_URL suporta webhook Discord ou Telegram sendMessage com TELEGRAM_CHAT_ID.

## Referências oficiais

- Bling OAuth/API: https://developer.bling.com.br/aplicativos e https://developer.bling.com.br/referencia
- Webhooks Bling: https://developer.bling.com.br/webhooks
- API Braspress: https://api.braspress.com/home
