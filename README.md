# Google Drive Sync (pessoal) — plugin do Obsidian

Sincroniza o seu cofre do Obsidian com uma pasta do Google Drive, nos dois sentidos, no **computador, Android e iPhone/iPad**.

- Sincroniza ao abrir o Obsidian, **ao voltar para o app**, **~20 s depois de você parar de editar**, a cada X minutos e pelo botão 🔄 (ou comando "Sincronizar agora")
- Ao sair do app com edições pendentes, envia na hora, antes de o sistema "congelar" o Obsidian
- Se você editou o mesmo arquivo em dois aparelhos, **nada se perde**: a versão do Drive fica no arquivo original e a sua vira `nota (conflito AAAA-MM-DD HHMM).md`
- Arquivos apagados vão para a lixeira (do Obsidian ou do Drive), não são excluídos para sempre
- Trava de segurança: se uma sincronização fosse apagar mais da metade dos arquivos, ela para e avisa
- A pasta `.obsidian` (configurações e plugins) não é sincronizada

---

## Passo 1 — Criar as credenciais no Google (uma vez só, uns 10 minutos)

1. Acesse **https://console.cloud.google.com** e crie um projeto (ex.: "Obsidian Sync").
2. Menu **APIs e serviços → Biblioteca** → procure **Google Drive API** → **Ativar**.
3. Menu **Google Auth Platform** (ou "Tela de consentimento OAuth"):
   - Tipo de usuário: **Externo**. Preencha o nome do app e o seu e-mail.
   - Em **Público-alvo**, clique em **Publicar app** para colocá-lo **Em produção**.
     ⚠️ Se ficar em "Teste", o Google desconecta você a cada 7 dias.
     Como o app é só seu e não foi verificado pelo Google, ao conectar vai aparecer "O Google não verificou este app". Clique em **Avançado → Acessar (não seguro)**. É o seu próprio app, então tudo bem.
4. Menu **Clientes → Criar cliente** e escolha o tipo conforme o modo que você vai usar:

| Modo no plugin | Tipo de cliente | Quando usar |
|---|---|---|
| **Por código** (recomendado) | **TVs e dispositivos de entrada limitada** | Você começa do zero ou a partir do cofre do computador. Conecta direto em cada aparelho. |
| **Acesso total** | **Aplicativo da Web** — em "URIs de redirecionamento autorizados" adicione `https://casojcode.github.io/Obsidian-gdrive-sync/oauth.html` | Suas notas **já estão** numa pasta do Drive e você quer usar essa pasta. Também conecta direto no tablet/celular. |

5. Copie o **ID do cliente** e a **chave secreta do cliente**.

> Por que dois modos? O Google só permite a conexão por código com acesso restrito: o plugin enxerga apenas os arquivos que ele mesmo enviou. Para ler uma pasta que já existe no Drive é preciso acesso total, que usa uma página de retorno (`oauth.html`, publicada no GitHub Pages deste repositório).

---

## Passo 2 — Instalar o plugin

Os arquivos do plugin são `main.js`, `manifest.json` e `styles.css`.

**Computador (Windows/Mac/Linux)**
1. Abra a pasta do cofre e entre em `.obsidian/plugins/` (pasta oculta; crie `plugins` se não existir).
2. Crie a pasta `gdrive-sync-pessoal` e coloque os 3 arquivos nela.
3. No Obsidian: **Configurações → Plugins da comunidade** → desative o "Modo restrito" → clique em recarregar → ative **Google Drive Sync (pessoal)**.

**Android**
Mesma coisa, usando um gerenciador de arquivos. O cofre costuma ficar em `Armazenamento interno/Documents/<nome do cofre>/.obsidian/plugins/` (ative "mostrar arquivos ocultos").

**iPhone/iPad**
O app Arquivos não mostra a pasta `.obsidian`. O caminho mais simples é o plugin **BRAT**: você publica estes arquivos num repositório do GitHub e o BRAT instala a partir dele. Outra opção é conectar o iPhone ao computador e copiar os arquivos pelo Finder ou iTunes, em Compartilhamento de Arquivos → Obsidian.

---

## Passo 3 — Conectar e sincronizar

### Modo "Por código" (recomendado)
1. No **computador onde estão suas notas**: Configurações do plugin → cole o Client ID e o Secret → **Conectar**.
2. Aparece um código. Abra `google.com/device` em qualquer navegador, digite o código e autorize.
3. Clique em **Sincronizar**. As notas sobem para a pasta `Obsidian` na raiz do Drive.
4. No **celular**: crie um cofre **vazio**, instale o plugin e conecte da mesma forma (ou use **Importar configuração**). Sincronize e as notas descem.

### Modo "Acesso total" (pasta que já existe no Drive)
1. Em qualquer aparelho: escolha o modo **Acesso total**, cole o Client ID e o Secret e toque em **Conectar**.
2. O Google abre no navegador. Autorize (se aparecer "O Google não verificou este app": **Avançado → Acessar**).
3. Na página final, toque em **Voltar ao Obsidian**. Se não voltar sozinho, copie o código e cole na janela do plugin.
4. Em **ID da pasta**, cole o link da pasta do Drive (ex.: `https://drive.google.com/drive/folders/1AbC...`).
5. Sincronize. Nos outros aparelhos, repita ou use **Copiar configuração → Importar**.

**Se no computador o cofre já é sincronizado pelo app "Google Drive para computador"**, não ative este plugin no computador: o próprio Drive cuida dele. Use o plugin só no tablet e no celular, apontando para a mesma pasta. Dois sincronizadores no mesmo cofre geram duplicatas.

**No tablet/celular, comece com um cofre vazio** para que a primeira sincronização apenas baixe as notas.

> ⚠️ O texto exportado (`GDS1:...`) dá acesso ao seu Drive. Não compartilhe e apague a mensagem depois de importar.

---

## Dicas e limitações

- **Faça um backup do cofre antes da primeira sincronização.**
- **Não use o Google Drive para computador sincronizando a mesma pasta ao mesmo tempo.** Escolha um dos dois para o cofre: dois sincronizadores no mesmo lugar causam duplicatas.
- Renomear um arquivo aparece como "apagou o antigo e criou o novo". Funciona, só gera mais tráfego.
- Google Docs/Planilhas nativos dentro da pasta são ignorados (não são arquivos de texto).
- Detalhes de erros aparecem no console: `Ctrl+Shift+I` no computador.
- "Reiniciar estado de sincronização" é seguro: faz o plugin comparar tudo de novo sem apagar nada.
