# Testes que o executor não escreve

Um executor que escreve o próprio teste pode acertar o teste e errar a tarefa. Para tarefa crítica ou de borda difícil, o coordenador escreve os testes antes e os passa em `tests` (formato em [contrato.md](contrato.md)).

## Testes de propriedade

Em vez de um exemplo, descreva uma regra que vale para qualquer entrada; a biblioteca gera centenas de casos e reduz o que falhou ao menor exemplo.

| Linguagem | Biblioteca |
| --- | --- |
| Python | Hypothesis |
| JavaScript e TypeScript | fast-check |
| Java | jqwik |
| Rust | proptest |
| Go | rapid |
| .NET | FsCheck |
| Scala | ScalaCheck |

Propriedades que costumam achar defeito:

- **Ida e volta:** `decode(encode(x)) == x`.
- **Invariante:** ordenar não muda o tamanho nem os elementos; o saldo nunca fica negativo.
- **Idempotência:** `normalize(normalize(x)) == normalize(x)`.
- **Oráculo:** o resultado é igual ao de uma versão simples e lenta.
- **Relação entre entradas:** acrescentar um filtro nunca aumenta a lista.
- **Entrada inválida:** erro previsto, nunca travamento.

Fixe a semente no teste ou no comando, para a falha se repetir. Limite o número de casos: cada critério tem prazo de 300 s. Os critérios rodam sem rede, então a biblioteca já precisa estar nas dependências do projeto (`setup.symlink` ou `setup.command`). Guarde o banco de exemplos da biblioteca (`.hypothesis/`, por exemplo) fora do repositório ou no `.gitignore`: um critério que muda arquivos reprova com `verification_mutated`.

Confira o `baseline` da execução: o teste novo precisa falhar na base. `acceptance_passes_on_base` diz qual critério já passa e, por isso, não prova nada.

## Testes e implementação em paralelo

1. Fixe a interface no brief das duas execuções: nomes, assinaturas, erros e formato dos dados.
2. Inicie a que escreve os testes: `allowed_paths` com a pasta de testes e, pelo caminho exato, os arquivos que os critérios citam. O critério só pode conferir a sintaxe, porque a implementação ainda não existe.
3. Inicie a que implementa: `allowed_paths` sem a pasta de testes. O critério precisa funcionar antes de os testes chegarem e rodá-los depois, como um comando que roda a pasta inteira. Não cite no brief os arquivos que a outra vai criar.
4. Com as duas terminadas e os testes lidos por você, junte-os: `verify --run <implementação> --with-tests-from <testes>`. Eles entram como ocultos, ficam na execução e valem também no `finish`, no `run --run` e no `deliver`.
5. Entregue as duas. Os testes não entram no patch da implementação: quem os leva é a execução que os escreveu.

Se os testes já estiverem prontos antes da implementação, é mais simples passá-los direto em `tests.hidden` no `plan`.
