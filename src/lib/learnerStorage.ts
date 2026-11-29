import { learner, storageFor } from "./learner";

export const learnerStorage = {
  getItem: (k: string) => storageFor(learner).getItem(k),
  setItem: (k: string, v: string) => storageFor(learner).setItem(k, v),
  removeItem: (k: string) => storageFor(learner).removeItem(k),
  keys: () => storageFor(learner).keys(),
};
