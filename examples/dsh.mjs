import { createDshEngine } from "@acuo/theseus/dsh";
import { calculate, localCalculator } from "./dispatch.mjs";

const engine = createDshEngine({ contextTokens: 8192, outputTokens: 1024 });
const { handler, verifyResult } = localCalculator();
const { answer } = await calculate(handler, verifyResult, engine);
console.log(answer);
