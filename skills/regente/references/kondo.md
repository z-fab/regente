# Kondo (opcional)

O Regente funciona sem o kondo. Quando o repositório tem `.kondo/` e o `task_key` (ou o `id`) da execução casa com um cartão, `plan`, `run` e `finish` devolvem um campo `kondo` com uma dica:

- cartão em `ready`: o comando para registrar o início com a aprovação literal do usuário;
- cartão em `building`: `kondo brief <cartão>` e o lembrete de registrar a entrega conferida.

O Regente nunca move cartões nem importa o plugin kondo. Sem `.kondo/`, nada muda.
