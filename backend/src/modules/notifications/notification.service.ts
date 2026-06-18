import { Injectable } from '@nestjs/common';
import { VaccineStatus } from '../../constants/enums';
import { addDays } from '../../utils/date';
import { PrismaService } from '../../prisma/prisma.service';

@Injectable()
export class NotificationService {
  constructor(private readonly prisma: PrismaService) {}

  list(userId: string) {
    return this.prisma.notification.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });
  }

  unreadCount(userId: string) {
    return this.prisma.notification.count({ where: { userId, read: false } });
  }

  markRead(id: string) {
    return this.prisma.notification.update({ where: { id }, data: { read: true } });
  }

  async scanAndCreateReminders() {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const vaccineWindowEnd = addDays(startOfDay, 7);
    const vaccineDue = await this.prisma.vaccineRecord.findMany({
      where: {
        nextDueDate: { gte: startOfDay, lte: vaccineWindowEnd },
        status: { not: VaccineStatus.COMPLETED },
      },
      include: { pet: true },
    });
    for (const item of vaccineDue) {
      const existing = await this.prisma.notification.findFirst({
        where: {
          userId: item.pet.ownerId,
          type: 'VACCINE',
          content: { contains: item.vaccineName },
          createdAt: { gte: startOfDay },
        },
      });
      if (!existing) {
        await this.prisma.notification.create({
          data: {
            userId: item.pet.ownerId,
            title: '疫苗即将到期',
            content: `${item.pet.name} 的 ${item.vaccineName} 需要续种，到期日 ${item.nextDueDate.toISOString().split('T')[0]}`,
            type: 'VACCINE',
          },
        }).catch(() => undefined);
      }
    }

    const policies = await this.prisma.insurancePolicy.findMany({
      where: { endDate: { gte: now, lte: addDays(now, 30) } },
      include: { pet: true },
    });
    for (const policy of policies) {
      await this.prisma.notification.create({
        data: {
          userId: policy.pet.ownerId,
          title: '保单即将续保',
          content: `${policy.pet.name} 的 ${policy.provider} 保单即将到期`,
          type: 'INSURANCE',
        },
      }).catch(() => undefined);
    }
  }
}
