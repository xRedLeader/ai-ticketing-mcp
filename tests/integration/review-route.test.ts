import { registerReviewRouteContractTests } from '../../src/testing/review-route-contracts.js';
import { adapters } from './helpers.js';

registerReviewRouteContractTests('PostgreSQL', async () => adapters());
