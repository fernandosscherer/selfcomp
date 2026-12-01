# Selfcomp Connect em homologação

O assistente funciona localmente em [127.0.0.1:4331/conectar/](http://127.0.0.1:4331/conectar/). A [página inicial local](http://127.0.0.1:4331/) permite testar o menu, a abertura, os serviços, o rodapé e o botão flutuante. Use apenas dados fictícios.

A conversa tem oito perguntas e uma etapa de revisão. As respostas aparecem imediatamente. O assistente aguarda três segundos antes de responder. Voltar e reiniciar cancelam o temporizador. Em caso de resposta de rede inconclusiva, o assistente repete o envio com os mesmos dados e o mesmo identificador de sessão.

## Rodar no repositório

Use Node.js 22.13 ou posterior com suporte a SQLite. Na pasta raiz, execute:

~~~sh
npm --prefix app ci
npm --prefix app run connect:test
npm --prefix app run connect:preview
~~~

O comando de prévia compila o Astro, serve as páginas e habilita a API no mesmo endereço. O servidor escuta somente em 127.0.0.1. A versão local usa o logotipo azul e preserva a rota de agendamento anterior. Os CTAs de cada serviço identificam a origem e podem sugerir um interesse que o visitante pode alterar.

## Dados e integrações

- A API grava em SQLite antes de liberar o encaminhamento. Uma repetição na mesma sessão reutiliza o registro. Os cliques finais são registrados separadamente das reservas.
- O padrão local grava o banco em app/.connect-data/leads.sqlite e gera uma prévia .eml em app/.connect-data/emails. Esses dados ficam fora da pasta pública e do Git. Os eventos locais registram apenas identificador aleatório, etapa, evento e data.
- O aviso de homologação fica em /conectar/privacidade.html. O rascunho fica na aba, com validade de uma hora após a última interação registrada. Confirmar o registro ou reiniciar descarta o rascunho no navegador.
- O botão do Calendly abre o perfil oficial informado pelo Fernando em https://calendly.com/fernando-sscherer. O WhatsApp comercial é +55 51 99369-6153. O preenchimento automático depende da URL específica do evento e da validação do widget. O clique no Calendly não comprova agendamento. O WhatsApp abre um rascunho com nome, empresa e interesses.
- O worker pode enviar SMTP autenticado e webhook n8n assinado. Os dois ficam desativados por padrão. As notificações têm fila e até cinco tentativas. O destino do webhook deve tratar o identificador do evento como chave de idempotência. Um SMTP que aceita a mensagem e perde a confirmação pode gerar reenvio.

| Variável | Uso |
| --- | --- |
| CONNECT_PORT | Porta local. O padrão é 4329. A variável PORT da hospedagem tem precedência. |\n| CONNECT_HOST | Interface de escuta. Use 0.0.0.0 na homologação remota atrás do proxy. O padrão local é 127.0.0.1. |
| CONNECT_DATA_DIR | Diretório privado do banco e dos e-mails simulados. |
| CONNECT_MODE | Use production somente na versão pública aprovada. O padrão exibe o aviso de homologação. |
| CONNECT_DB_DRIVER | sqlite por padrão. Use mysql para homologação com MySQL e produção. |
| DB_HOST, DB_PORT, DB_USER, DB_PASSWORD, DB_NAME | MySQL privado. A porta padrão é 3306. O usuário deve poder criar as tabelas da aplicação. |
| CONNECT_PUBLIC_ORIGINS | Origens HTTPS permitidas, separadas por vírgula. Configure https://selfcomp.com.br e https://www.selfcomp.com.br se ambas servirem a página. |
| CONNECT_TRUST_LOCAL_PROXY | Habilite somente se a homologação confirmar que o proxy local sobrescreve X-Real-IP. |
| CONNECT_PRIVACY_URL, CONNECT_PRIVACY_VERSION | Link HTTPS e versão da política oficial aprovada. Obrigatórios no modo de produção. |
| CONNECT_ENABLE_DELIVERY | Habilita notificações externas quando definida como true. |
| CONNECT_SMTP_HOST, CONNECT_SMTP_PORT | Servidor SMTP autenticado e porta. O padrão é 587 com TLS obrigatório. |
| CONNECT_SMTP_USER, CONNECT_SMTP_PASS | Credenciais privadas do SMTP. |
| CONNECT_MAIL_FROM, CONNECT_MAIL_TO | Remetente autenticado e destinatário comercial. |
| CONNECT_WEBHOOK_URL, CONNECT_WEBHOOK_SECRET | Endpoint HTTPS e segredo da assinatura HMAC. |

O webhook envia os eventos lead.created, lead.whatsapp.clicked e lead.calendly.clicked. A assinatura cobre o timestamp, um ponto e o corpo original. O receptor deve validar a assinatura, limitar a tolerância do timestamp e aceitar cada identificador uma única vez. O código não habilita integrações sem configuração. Guarde credenciais fora do Git.

## Preparar na Hostinger

A configuração candidata usa o tipo Other da Hostinger com Node.js 22, diretório app, build npm run build, saída dist e ponto de entrada connect-server/server.mjs. O servidor atende pela porta definida em PORT. Confirmar esses caminhos e a disponibilidade do processo em um deploy temporário e protegido. Não enviar a branch para main antes da aprovação, pois main publica automaticamente.

Use um banco MySQL exclusivo para a homologação e outro para produção. O servidor cria as tabelas ao iniciar. Não copie os leads fictícios do SQLite para produção. Guardar credenciais MySQL e SMTP em variáveis privadas no painel. Configurar backup e validar restauração antes de coletar dados reais.

O modo público verifica a configuração do MySQL, a origem HTTPS, a política de privacidade e o SMTP antes de iniciar. Um cadastro confirmado aciona a fila após a gravação. Como a hospedagem não garante execução contínua em segundo plano, o comando npm run connect:drain reprocessa um lote de até oito notificações vencidas, sem abrir uma porta, e sinaliza falhas no código de saída. A rotina de retentativas e seus alertas ainda precisam ser aprovados e configurados. Na homologação local, o padrão continua gerando e-mails de teste.

O teste adicional com MySQL usa CONNECT_TEST_MYSQL_SOCKET apontando para uma instância descartável em socket privado. O teste cria e remove bancos de teste. Nunca aponte para o banco da hospedagem. O plano preserva o DNS atual.

## Antes do lançamento

- Aprovar a política de privacidade definitiva, o prazo de retenção e a exclusão dos dados. O adaptador MySQL foi testado localmente. Validar o banco, backups, restauração e HTTPS na hospedagem antes de começar a coleta pública.
- Configurar e validar o SMTP comercial em ambiente autorizado. Validar o endpoint e os segredos do n8n, se a integração for habilitada.
- Confirmar o tipo de evento do Calendly, o preenchimento automático e a integração de confirmação de reservas. Confirmar o uso do recurso oficial de marca do WhatsApp. A homologação usa um ícone de conversa ao lado do nome do serviço.
- O painel autenticado, os relatórios agregados e a integração DeskAI pertencem às fases seguintes. Turnstile pode ser habilitado na infraestrutura pública se a proteção contra abuso exigir.
- Nenhuma alteração de produção foi feita por esta entrega.
