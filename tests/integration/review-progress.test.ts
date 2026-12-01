import { registerReviewProgressContractTests } from '../../src/testing/review-progress-contracts.js';
import { adapters } from './helpers.js';

registerReviewProgressContractTests('PostgreSQL', async () => adapters());
