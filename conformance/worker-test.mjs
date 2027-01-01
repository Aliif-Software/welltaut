import app from '../build/blood/edge.mjs';
import { checkEdge } from './worker-fixture.mjs';

export default {
  async test() {
    await checkEdge(app);
  },
};
