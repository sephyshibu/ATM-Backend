import { Module } from "@nestjs/common"

import { LeadsModule } from "../leads/leads.module"
import { TemplatesModule } from "../templates/templates.module"
import { DeliverabilityService } from "./deliverability.service"
import { EmailCheckService } from "./email-check.service"
import { LemlistClient } from "./lemlist-client"
import { LemlistWebhookController, OutreachController } from "./outreach.controller"
import { OutreachService } from "./outreach.service"
import { ReleaseController } from "./release.controller"
import { ReleaseService } from "./release.service"

@Module({
  imports: [LeadsModule, TemplatesModule],
  controllers: [OutreachController, LemlistWebhookController, ReleaseController],
  providers: [OutreachService, LemlistClient, DeliverabilityService, EmailCheckService, ReleaseService],
  exports: [OutreachService, LemlistClient],
})
export class OutreachModule {}
