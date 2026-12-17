REI DOS PATINETES — pacote inicial para Render

1) Envie esta pasta para um repositório GitHub.
2) No Render, escolha New > Blueprint e conecte o repositório.
3) O render.yaml cria o Web Service e PostgreSQL.
4) Depois do deploy, confira /api/health.
5) Antes de vender: criar tabela orders no PostgreSQL, adicionar migrações,
   painel administrativo autenticado, frete e integração oficial CashinPay.

IMPORTANTE:
- Pix está DESATIVADO neste pacote.
- Não adicione segredos no código ou no GitHub.
- As chaves CashinPay devem ser variáveis secretas no Render.
- Só implementar cobrança depois de obter documentação oficial atual da API
  e validar webhook/assinatura, valor, status e idempotência.
- Produtos e valores são exemplos; confirme fornecedor, estoque, fotos,
  especificações e preços reais.
