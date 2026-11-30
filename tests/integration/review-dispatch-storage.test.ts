import { registerReviewDispatchStorageContractTests } from '../../src/testing/review-dispatch-storage-contracts.js';
import { adapters } from './helpers.js';

registerReviewDispatchStorageContractTests('PostgreSQL', async () => adapters());
