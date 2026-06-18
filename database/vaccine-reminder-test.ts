import { PrismaClient, VaccineStatus } from '@prisma/client';
import { NotificationService } from '../src/modules/notifications/notification.service';
import { PrismaService } from '../src/prisma/prisma.service';

const prisma = new PrismaClient();
const prismaService = new PrismaService();
const notificationService = new NotificationService(prismaService);

const addDays = (date: Date, days: number) => {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
};

const fmtDate = (d: Date) => d.toISOString().split('T')[0];

async function runTest() {
  console.log('\n=== 疫苗到期提醒逻辑验收测试 ===\n');

  const owner = await prisma.user.findFirst({ where: { email: 'owner@petcare.test' } });
  if (!owner) {
    console.log('❌ 未找到测试用户，请先执行 seed');
    await prisma.$disconnect();
    process.exit(1);
  }

  await prisma.notification.deleteMany({ where: { userId: owner.id, type: 'VACCINE' } });
  console.log('✅ 已清理历史疫苗通知\n');

  const now = new Date();
  const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  console.log('【测试数据概览】');
  console.log(`  扫描基准时间: ${fmtDate(startOfDay)}`);
  console.log(`  提醒窗口范围: ${fmtDate(startOfDay)} ~ ${fmtDate(addDays(startOfDay, 7))}\n`);

  const vaccines = await prisma.vaccineRecord.findMany({ where: { pet: { ownerId: owner.id } }, include: { pet: true } });

  console.log('【准备的测试数据】');
  for (const v of vaccines) {
    const daysDiff = Math.ceil((v.nextDueDate.getTime() - startOfDay.getTime()) / (1000 * 60 * 60 * 24));
    const inWindow = daysDiff >= 0 && daysDiff <= 7;
    const isCompleted = v.status === VaccineStatus.COMPLETED;
    const category =
      isCompleted ? '✅ 已完成' :
      inWindow ? '⚠️  临期（0-7天）' :
      daysDiff > 7 ? '📅 远期（>7天）' :
      '⏰ 历史过期（<0天）';
    console.log(`  - ${v.vaccineName} | 到期: ${fmtDate(v.nextDueDate)} (${daysDiff > 0 ? '+' : ''}${daysDiff}天) | 状态: ${v.status} | ${category}`);
  }

  console.log('\n【预期结果】');
  console.log('  ✅ 临期（0-7天，非COMPLETED）→ 生成提醒');
  console.log('  ❌ 远期（>7天）→ 不生成提醒');
  console.log('  ❌ 历史过期（<0天）→ 不生成提醒');
  console.log('  ❌ 已完成（COMPLETED）→ 不生成提醒\n');

  console.log('【执行扫描】');
  await notificationService.scanAndCreateReminders();

  const notifications = await prisma.notification.findMany({
    where: { userId: owner.id, type: 'VACCINE' },
    orderBy: { createdAt: 'desc' },
  });

  console.log(`\n【扫描结果】生成了 ${notifications.length} 条疫苗通知：`);
  for (const n of notifications) {
    console.log(`  • [${n.createdAt.toLocaleString()}] ${n.title}: ${n.content}`);
  }

  console.log('\n【验证断言】');
  let passed = 0;
  let failed = 0;

  const expectedInWindow = vaccines.filter(v => {
    const daysDiff = Math.ceil((v.nextDueDate.getTime() - startOfDay.getTime()) / (1000 * 60 * 60 * 24));
    return daysDiff >= 0 && daysDiff <= 7 && v.status !== VaccineStatus.COMPLETED;
  });

  const test1 = notifications.length === expectedInWindow.length;
  console.log(`  ${test1 ? '✅' : '❌'} 断言1: 生成 ${expectedInWindow.length} 条提醒，实际 ${notifications.length} 条`);
  test1 ? passed++ : failed++;

  for (const v of expectedInWindow) {
    const found = notifications.some(n => n.content.includes(v.vaccineName));
    console.log(`  ${found ? '✅' : '❌'} 断言: 临期疫苗「${v.vaccineName}」应该有提醒，${found ? '已找到' : '未找到'}`);
    found ? passed++ : failed++;
  }

  const shouldNotNotify = vaccines.filter(v => {
    const daysDiff = Math.ceil((v.nextDueDate.getTime() - startOfDay.getTime()) / (1000 * 60 * 60 * 24));
    return daysDiff < 0 || daysDiff > 7 || v.status === VaccineStatus.COMPLETED;
  });
  for (const v of shouldNotNotify) {
    const found = notifications.some(n => n.content.includes(v.vaccineName));
    console.log(`  ${!found ? '✅' : '❌'} 断言: ${
      v.status === VaccineStatus.COMPLETED ? '已完成' :
      Math.ceil((v.nextDueDate.getTime() - startOfDay.getTime()) / (1000 * 60 * 60 * 24)) > 7 ? '远期' : '历史过期'
    }「${v.vaccineName}」不应有提醒，${!found ? '正确未生成' : '错误生成了'}`);
    !found ? passed++ : failed++;
  }

  console.log('\n【重复提醒测试】');
  const beforeCount = notifications.length;
  await notificationService.scanAndCreateReminders();
  let afterCount = await prisma.notification.count({ where: { userId: owner.id, type: 'VACCINE' } });
  let testDedup = afterCount === beforeCount;
  console.log(`  ${testDedup ? '✅' : '❌'} 断言: 同天重复扫描不应重复生成提醒。扫描前 ${beforeCount} 条，扫描后 ${afterCount} 条`);
  testDedup ? passed++ : failed++;

  console.log('\n【跨天去重测试】模拟把已有通知的创建时间改为昨天，再次扫描');
  await prisma.notification.updateMany({
    where: { userId: owner.id, type: 'VACCINE' },
    data: { createdAt: addDays(startOfDay, -1) },
  });
  await notificationService.scanAndCreateReminders();
  afterCount = await prisma.notification.count({ where: { userId: owner.id, type: 'VACCINE' } });
  const testCrossDay = afterCount === beforeCount;
  console.log(`  ${testCrossDay ? '✅' : '❌'} 断言: 跨天扫描同一条疫苗记录不应重复生成提醒。修改时间前 ${beforeCount} 条，跨天扫描后 ${afterCount} 条`);
  testCrossDay ? passed++ : failed++;

  console.log('\n【新增临期疫苗正常提醒测试】新增一条窗口内的疫苗记录，再次扫描');
  const pet = await prisma.pet.findFirst({ where: { ownerId: owner.id } });
  const vet = await prisma.user.findFirst({ where: { email: 'vet@petcare.test' } });
  const newVaccine = await prisma.vaccineRecord.create({
    data: {
      petId: pet!.id,
      vaccineName: '新生入窗疫苗-B型流感',
      batchNo: 'FLU-B-NEW-007',
      nextDueDate: addDays(startOfDay, 5),
      vetId: vet!.id,
      status: VaccineStatus.PENDING,
    },
  });
  await notificationService.scanAndCreateReminders();
  afterCount = await prisma.notification.count({ where: { userId: owner.id, type: 'VACCINE' } });
  const newNotif = await prisma.notification.findFirst({
    where: { userId: owner.id, type: 'VACCINE', vaccineRecordId: newVaccine.id },
    orderBy: { createdAt: 'desc' },
  });
  const testNewVaccine = afterCount === beforeCount + 1 && newNotif !== null;
  console.log(`  ${testNewVaccine ? '✅' : '❌'} 断言: 新增临期疫苗应正常生成提醒。期望 ${beforeCount + 1} 条，实际 ${afterCount} 条，新疫苗关联通知${newNotif ? '已找到' : '未找到'}`);
  testNewVaccine ? passed++ : failed++;

  console.log(`\n=== 测试总结: ${passed} 通过, ${failed} 失败 ===`);
  if (failed === 0) {
    console.log('🎉 所有测试通过！\n');
  } else {
    console.log('⚠️  有测试失败，请检查逻辑。\n');
    process.exit(1);
  }

  await prisma.$disconnect();
}

runTest().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
