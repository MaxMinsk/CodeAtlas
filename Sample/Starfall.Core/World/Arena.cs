using Starfall.Core.Abilities;
using Starfall.Core.Characters;
using Starfall.Core.Combat;
using Starfall.Core.Events;

namespace Starfall.Core.World;

public sealed class Arena
{
    public EventBus Events { get; } = new();

    public void PlayRound(Player player, Enemy enemy)
    {
        var damage = new DamageService(Events);
        var combat = new CombatSystem(damage);

        combat.Strike(player, enemy);
        combat.CounterAttack(enemy, player);

        if (!player.IsDead)
            new Fireball(damage).Cast(enemy);
    }
}
