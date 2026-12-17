using Starfall.Core.Characters;

namespace Starfall.Core.Combat;

public sealed class CombatSystem(DamageService damage)
{
    public void Strike(Player player, Enemy enemy)
    {
        if (player.IsDead)
            return;

        damage.ApplyDamage(enemy, player.Weapon);
    }

    public int CounterAttack(Enemy enemy, Player player)
    {
        if (enemy.IsDead)
            return 0;

        return damage.ApplyDamage(player, enemy.Strength);
    }
}
