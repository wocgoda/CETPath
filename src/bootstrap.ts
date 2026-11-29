import { initializeLearner } from "./lib/learner";

void initializeLearner().then(() => import("./main"));
