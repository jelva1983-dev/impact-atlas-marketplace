import { evaluateA2Projection } from "./a2-generic-evaluator.ts";
import { createA2SyntheticFixture } from
  "../fixtures/a2-generic-evaluator-fixtures.ts";

const fixture = createA2SyntheticFixture();
const result = evaluateA2Projection(
  fixture.oracle,
  fixture.atlas,
  fixture.protocol
);

process.stdout.write(`${result.evaluationDigest}\n`);
