import { registerReviewReadinessContractTests } from '../../src/testing/review-readiness-contracts.js';
import { adapters } from './helpers.js';

registerReviewReadinessContractTests('PostgreSQL', async () => adapters());
