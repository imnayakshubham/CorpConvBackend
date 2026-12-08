const MAX_PAGE_SIZE = 50;

const clampLimit = (value, defaultLimit, maxLimit = MAX_PAGE_SIZE) => {
    const parsed = parseInt(value, 10);
    if (!Number.isFinite(parsed) || parsed < 1) return defaultLimit;
    return Math.min(parsed, maxLimit);
};

module.exports = { clampLimit, MAX_PAGE_SIZE };
