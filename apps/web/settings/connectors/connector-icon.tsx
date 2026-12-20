import type { ConnectorView } from '../../../../packages/contracts/connectors.ts';
import {
  FeishuIcon,
  FigmaIcon,
  GitHubIcon,
  GmailIcon,
  GoogleCalendarIcon,
  GoogleDocsIcon,
  GoogleDriveIcon,
  GoogleSheetsIcon,
  SlackIcon,
} from '../connector-icons.tsx';

export function ConnectorIcon({ icon }: { icon: ConnectorView['icon'] }) {
  switch (icon) {
    case 'github': return <GitHubIcon />;
    case 'gmail': return <GmailIcon />;
    case 'calendar': return <GoogleCalendarIcon />;
    case 'drive': return <GoogleDriveIcon />;
    case 'docs': return <GoogleDocsIcon />;
    case 'sheets': return <GoogleSheetsIcon />;
    case 'figma': return <FigmaIcon />;
    case 'slack': return <SlackIcon />;
    case 'feishu': return <FeishuIcon />;
  }
}
