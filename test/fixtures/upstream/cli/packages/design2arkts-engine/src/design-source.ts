const DESIGN_SERVICES = ['pixso', 'figma'] as const;
const DESIGN_FILES = ['others-html', 'others-visual'] as const;
export const DESIGN_SOURCES = [...DESIGN_SERVICES, ...DESIGN_FILES] as const;
