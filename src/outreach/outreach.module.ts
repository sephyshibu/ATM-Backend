import { Module } from "@nestjs/common"

import { LeadsModule } from "../leads/leads.module"
import { TemplatesModule } from "../templates/templates.module"
import { DeliverabilityService } from "./deliverability.service"
import { EmailCheckService } from "./email-check.service"
import { LemlistClient } from "./lemlist-client"
import { LemlistWebhookController, OutreachController } from "./outreach.controller"
import { OutreachService } from "./outreach.service"

@Module({
  imports: [LeadsModule, TemplatesModule],
  controllers: [OutreachController, LemlistWebhookController],
  providers: [OutreachService, LemlistClient, DeliverabilityService, EmailCheckService],
  exports: [OutreachService],
})
export class OutreachModule {}
