declare const flags: { isEnabled(name: string): boolean };
declare function registerFeatureFlag(name: string): void;

registerFeatureFlag('house-active');
registerFeatureFlag('house-dead');

export const configActive = process.env.FEATURE_CONFIG_ACTIVE === 'true';
export const configOrphan = process.env.FEATURE_CONFIG_ORPHAN === 'true';
export const houseActive = flags.isEnabled('house-active');
