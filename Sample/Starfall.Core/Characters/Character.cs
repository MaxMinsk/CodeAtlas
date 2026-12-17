using System;

namespace Starfall.Core.Characters;

public abstract class Character
{
    public int Health { get; private set; } = 100;
    public int Armor { get; protected set; }
    public bool IsDead => Health == 0;

    public void TakeDamage(int damage)
    {
        Health = Math.Max(0, Health - Math.Max(0, damage));
    }

    public void Heal(int amount)
    {
        if (!IsDead)
            Health = Math.Clamp(Health + amount, 0, 100);
    }
}
