// Lab's Markdown imports load as text: Alchemy's build rule for Lab (stack/lab.ts), and the test
// compositions' loader (worker/shared/testing/platformBuild.ts).
declare module "*.md" {
  const text: string;
  export default text;
}
