// Ends with 0 when the address gives a good answer. For Docker's health checks.
const [url = ''] = process.argv.slice(2);
process.exit(await fetch(url).then(({ ok }) => (ok ? 0 : 1), () => 1));
