import React from 'react';

// ============================================================================
// BESPOKE GEOMETRIC VECTOR GLYPHS FOR SYNAPSE
// Custom architectural marks designed specifically for SYNAPSE's print system
// (replacing generic thin-stroke SaaS icons on hero & transport controls).
// ============================================================================

interface IconProps {
  size?: number;
  color?: string;
  className?: string;
  style?: React.CSSProperties;
}

export const GlyphPlay: React.FC<IconProps> = ({ size = 14, color = 'currentColor', style }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ color, ...style }} aria-hidden="true">
    <path d="M3 2L14 8L3 14V2Z" fill="currentColor" />
  </svg>
);

export const GlyphPause: React.FC<IconProps> = ({ size = 14, color = 'currentColor', style }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ color, ...style }} aria-hidden="true">
    <rect x="3" y="2" width="3.8" height="12" fill="currentColor" />
    <rect x="9.2" y="2" width="3.8" height="12" fill="currentColor" />
  </svg>
);

export const GlyphPrev: React.FC<IconProps> = ({ size = 14, color = 'currentColor', style }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ color, ...style }} aria-hidden="true">
    <rect x="2" y="2.5" width="2.2" height="11" fill="currentColor" />
    <path d="M13.5 2.5L5.2 8L13.5 13.5V2.5Z" fill="currentColor" />
  </svg>
);

export const GlyphNext: React.FC<IconProps> = ({ size = 14, color = 'currentColor', style }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ color, ...style }} aria-hidden="true">
    <path d="M2.5 2.5L10.8 8L2.5 13.5V2.5Z" fill="currentColor" />
    <rect x="11.8" y="2.5" width="2.2" height="11" fill="currentColor" />
  </svg>
);

export const GlyphShuffle: React.FC<IconProps> = ({ size = 14, color = 'currentColor', style }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ color, ...style }} aria-hidden="true">
    <path d="M1.5 4.5H5L10.5 11.5H14" stroke="currentColor" strokeWidth="1.7" />
    <path d="M1.5 11.5H5L10.5 4.5H14" stroke="currentColor" strokeWidth="1.7" />
    <path d="M12 2.5L14.5 4.5L12 6.5" fill="currentColor" />
    <path d="M12 9.5L14.5 11.5L12 13.5" fill="currentColor" />
  </svg>
);

export const GlyphRepeat: React.FC<IconProps & { one?: boolean }> = ({
  size = 14,
  color = 'currentColor',
  one = false,
  style,
}) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ color, ...style }} aria-hidden="true">
    <path d="M2.5 7V4H12.5" stroke="currentColor" strokeWidth="1.7" />
    <path d="M10.5 1.8L13.8 4L10.5 6.2V1.8Z" fill="currentColor" />
    <path d="M13.5 9V12H3.5" stroke="currentColor" strokeWidth="1.7" />
    <path d="M5.5 9.8L2.2 12L5.5 14.2V9.8Z" fill="currentColor" />
    {one && <rect x="7.1" y="6" width="1.8" height="4" fill="currentColor" />}
  </svg>
);

export const GlyphStage: React.FC<IconProps> = ({ size = 16, color = 'currentColor', style }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ color, ...style }} aria-hidden="true">
    <path d="M1.5 5.5V1.5H5.5" stroke="currentColor" strokeWidth="1.8" />
    <path d="M10.5 1.5H14.5V5.5" stroke="currentColor" strokeWidth="1.8" />
    <path d="M14.5 10.5V14.5H10.5" stroke="currentColor" strokeWidth="1.8" />
    <path d="M5.5 14.5H1.5V10.5" stroke="currentColor" strokeWidth="1.8" />
    <rect x="6" y="6" width="4" height="4" fill="currentColor" />
  </svg>
);

export const GlyphDisc: React.FC<IconProps> = ({ size = 16, color = 'currentColor', style }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" style={{ color, ...style }} aria-hidden="true">
    <rect x="1.5" y="1.5" width="13" height="13" stroke="currentColor" strokeWidth="1.5" />
    <circle cx="8" cy="8" r="3.6" stroke="currentColor" strokeWidth="1.4" />
    <rect x="7" y="7" width="2" height="2" fill="currentColor" />
  </svg>
);

export const GlyphSynapseMark: React.FC<{ size?: number }> = ({ size = 22 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 64 64"
    fill="none"
    shapeRendering="crispEdges"
    aria-hidden="true"
  >
    {/* North-West 4-Axis Resonance Wing */}
    <path
      fill="var(--accent-secondary, #415FD6)"
      d="M30 0H34V4H36V8H40V12H34V14H28V16H24V18H22V20H20V22H18V24H16V28H14V34H12V40H8V36H4V34H0V30H4V28H8V24H10V20H12V16H14V14H16V12H20V10H24V8H28V4H30Z"
    />
    {/* South-East 4-Axis Resonance Wing (180° phase twin) */}
    <path
      fill="var(--accent-tertiary, #E85838)"
      d="M52 24H56V28H60V30H64V34H60V36H56V40H54V44H52V48H50V50H48V52H44V54H40V56H36V60H34V64H30V60H28V56H24V52H30V50H36V48H40V46H42V44H44V42H46V40H48V36H50V30H52Z"
    />
    {/* Central Stepped S-Spark Impulse */}
    <path
      fill="var(--accent-primary, #F2B84B)"
      d="M44 12H52V16H50V18H46V20H34V22H32V26H34V28H38V30H40V32H42V34H44V40H42V42H40V44H38V46H36V48H32V50H20V52H12V48H14V46H18V44H30V42H32V38H30V36H26V34H24V32H22V30H20V24H22V22H24V20H26V18H28V16H32V14H44Z"
    />
    {/* Luminous Synaptic Core Aperture */}
    <path
      fill="var(--ink-primary, #F4F1EA)"
      d="M30 28H34V30H36V34H34V36H30V34H28V30H30Z"
    />
  </svg>
);
