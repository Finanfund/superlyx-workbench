// Git starts this helper as a separate process. The token exists only in that
// child environment; it is never embedded in command arguments, URLs or logs.
const prompt = process.argv.slice(2).join(" ");
process.stdout.write(/username/i.test(prompt) ? "git\n" : `${process.env.WORKBENCH_OVERLEAF_GIT_TOKEN || ""}\n`);
