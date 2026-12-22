# Tests the executor does not write

An executor that writes its own tests can pass them and still get the task wrong. For critical work or tricky edge cases, the coordinator writes the tests first and passes them in `tests`. The format is in [contract.md](contract.md#coordinator-tests).

## Property tests

Instead of an example, describe a rule that holds for any input. The library generates hundreds of cases and shrinks a failure to the smallest example.

| Language | Library |
| --- | --- |
| Python | Hypothesis |
| JavaScript and TypeScript | fast-check |
| Java | jqwik |
| Rust | proptest |
| Go | rapid |
| .NET | FsCheck |
| Scala | ScalaCheck |

Properties that often find bugs:

- **Round trip:** `decode(encode(x)) == x`.
- **Invariant:** sorting keeps the size and the elements; a balance never goes negative.
- **Idempotence:** `normalize(normalize(x)) == normalize(x)`.
- **Oracle:** the result equals that of a simple, slow version.
- **Relation between inputs:** adding a filter never makes the list longer.
- **Invalid input:** an expected error, never a crash.

In practice:

- Fix the seed in the test or in the command, so that a failure repeats.
- Limit the number of cases: each criterion has 300 s by default.
- The criteria run without network, so the library must already be a dependency of the project (`setup.symlink` or `setup.command`).
- Keep the library's example database (such as `.hypothesis/`) out of the repository or in `.gitignore`. A criterion that changes files fails with `verification_mutated`.
- Check the run's `baseline`: a new test must fail on the base. `acceptance_passes_on_base` names the criteria that already pass and so prove nothing.

## Tests and implementation in parallel

1. Fix the interface in both briefs: names, signatures, errors and data format.
2. Start the run that writes the tests, with the test folder in `allowed_paths`. Its criterion can only check the syntax, because the implementation does not exist yet.
3. Start the run that implements, without the test folder in `allowed_paths`. Its criterion must work before the tests arrive and run them afterwards, such as a command that runs the whole folder. Do not name the files the other run will create.
4. When both have ended and you have read the tests, join them: `verify --run <implementation> --with-tests-from <tests>`. The run that wrote the tests must be verified. Its files become hidden tests of the implementation, and also apply to `finish`, `run --run` and `deliver`.
5. Deliver both. The tests are not part of the implementation's patch: the run that wrote them delivers them.

If the tests are ready before the implementation starts, pass them in `tests.hidden` in the `plan` instead.
