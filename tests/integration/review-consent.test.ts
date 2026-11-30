import { registerReviewConsentContractTests } from '../../src/testing/review-consent-contracts.js';
import { adapters } from './helpers.js';

registerReviewConsentContractTests('PostgreSQL', async () => adapters());
