using System;
using Starfall.Core.Characters;
using Starfall.Core.Events;

namespace Starfall.Core.Combat;

public sealed class DamageService : IDamageService
{
    private readonly EventBus _events;

    public DamageService(EventBus events)
    {
        _events = events;
    }

    public int ApplyDamage(Character target, int amount)
    {
        if (target.IsDead || amount <= 0)
            return 0;

        // Armor absorbs part of the incoming damage
        var damage = Math.Max(1, amount - target.Armor);
        target.TakeDamage(damage);

        _events.Publish(new DamageEvent(target, damage));
        return damage;
    }

    public int ApplyDamage(Character target, Weapon weapon)
    {
        return ApplyDamage(target, weapon.Power);
    }
}
