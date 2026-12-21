// Ordena os candidatos de um best-of-n que terminaram: primeiro os que passaram nos critérios, do menor
// diff para o maior; depois os outros, com o motivo. Não escolhe: quem aceita é o coordenador.
export function rankCandidates(results) {
  const order = (a, b) => Number(b.eligible) - Number(a.eligible) || (a.eligible ? a.lines - b.lines || a.files - b.files : 0) || a.run.localeCompare(b.run);
  return [...results].sort(order).map((item, i) => ({ position: i + 1, ...item,
    ...(item.eligible ? { message: `Passou nos critérios com ${item.lines} linha(s) em ${item.files} arquivo(s).` } : {}) }));
}
