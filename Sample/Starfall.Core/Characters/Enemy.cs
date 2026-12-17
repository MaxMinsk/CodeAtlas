namespace Starfall.Core.Characters;

public sealed class Enemy : Character
{
    public int Strength { get; }

    public Enemy(int strength, int armor)
    {
        Strength = strength;
        Armor = armor;
    }
}
